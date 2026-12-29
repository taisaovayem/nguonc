import { webcrypto } from 'node:crypto';
import { browserFetch, type UpstreamFetcher } from './browser-fetch.js';

export interface HlsSessionInput {
  playlist: string;
  sourceUrl: string;
  expiresAt: number;
  refresh: () => Promise<HlsSessionRefresh | undefined>;
  decryptPlaylist: (encryptedPlaylist: string) => Promise<string>;
  videoHash: string;
  playlistName?: string;
  refererUrl?: string;
  resourceHeaders?: (url: URL) => Promise<HeadersInit | undefined>;
}

export interface HlsSessionRefresh {
  playlist: string;
  sourceUrl: string;
  expiresAt: number;
}

export interface HlsProxyPort {
  createSession(input: HlsSessionInput): string | undefined;
}

export interface EmbedResolverOptions {
  playlistPublisher?: HlsProxyPort;
  timeoutMs?: number;
  fetcher?: UpstreamFetcher;
}

interface StreamBootstrap {
  api: string;
  video: string;
  preissued?: PlaylistGrant;
}

interface PlaylistGrant {
  playlist: string;
  playlistFormat?: string;
  issuedAt: number;
  expiresAt: number;
}

interface StreamAccessGrant {
  id: string;
  proof: string;
  ticket: string;
  seconds: number;
  native: boolean;
}

interface AesGcmEnvelope {
  format: 'aesgcm-v1';
  iv: string;
  data: string;
}

const STREAMC_REFERRER = 'https://phim.nguonc.com/';

export class EmbedResolver {
  private readonly timeoutMs: number;
  private readonly fetcher: UpstreamFetcher;

  constructor(private readonly options: EmbedResolverOptions) {
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetcher = options.fetcher ?? browserFetch;
  }

  async resolve(embedUrl: string, playlistName?: string): Promise<string | undefined> {
    if (!this.options.playlistPublisher) return undefined;

    const embed = parseEmbedUrl(embedUrl);
    if (!embed) return undefined;

    try {
      const access = new StreamCAccess(embed.url, this.fetcher, this.timeoutMs);
      const refreshed = await this.loadPlaylist(embed.url, embed.hash, access);
      if (!refreshed) return undefined;
      return this.options.playlistPublisher.createSession({
        ...refreshed,
        playlistName,
        refererUrl: embed.url.toString(),
        videoHash: embed.hash,
        decryptPlaylist: (encryptedPlaylist) => decryptPlaylistForVideo(encryptedPlaylist, embed.hash),
        refresh: () => this.loadPlaylist(embed.url, embed.hash, access),
        resourceHeaders: (url) => access.headersFor(url),
      });
    } catch {
      return undefined;
    }
  }

  private async bootstrap(embedUrl: URL, videoHash: string): Promise<StreamBootstrap | undefined> {
    const body = JSON.stringify({
      action: 'bootstrap',
      referrer: STREAMC_REFERRER,
      frame_origins: [new URL(STREAMC_REFERRER).origin],
      request_grant: true,
      playlist_format: 'aesgcm-v2',
      pretty_url: true,
      path_chunks: true,
      bootstrap_format: 'aesgcm-v1',
    });
    const headers = new Headers(streamHeaders(embedUrl));
    headers.set('Content-Type', 'application/json');
    const response = await this.fetcher(embedUrl, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) return undefined;

    const payload = await response.json() as unknown;
    const bootstrap = await decryptBootstrap(payload, embedUrl);
    return isStreamBootstrap(bootstrap, embedUrl, videoHash) ? bootstrap : undefined;
  }

  private async loadPlaylist(embedUrl: URL, videoHash: string, access: StreamCAccess): Promise<HlsSessionRefresh | undefined> {
    const bootstrap = await this.bootstrap(embedUrl, videoHash);
    if (!bootstrap) return undefined;

    const grant = validateGrant(bootstrap.preissued);
    if (!grant) return undefined;

    const accessGrant = readAccessGrant(bootstrap.preissued, grant.playlistFormat);
    if (accessGrant === null || (access.active && !accessGrant)) return undefined;
    if (accessGrant) access.replace(accessGrant, grant.expiresAt);

    const playlistHeaders = new Headers(streamHeaders(embedUrl));
    const sessionHeaders = await access.headersFor(new URL(grant.playlist));
    if (sessionHeaders) new Headers(sessionHeaders).forEach((value, key) => playlistHeaders.set(key, value));

    const playlistResponse = await this.fetcher(grant.playlist, {
      headers: playlistHeaders,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!playlistResponse.ok) return undefined;

    return {
      playlist: await decryptPlaylistForVideo(await playlistResponse.text(), videoHash),
      sourceUrl: playlistResponse.url || grant.playlist,
      expiresAt: grant.expiresAt * 1_000,
    };
  }

}

class StreamCAccess {
  private id = '';
  private proof = '';
  private ticket = '';
  private expiresAt = 0;
  private refreshAt = 0;
  private renewPromise?: Promise<void>;
  active = false;

  constructor(
    private readonly embedUrl: URL,
    private readonly fetcher: UpstreamFetcher,
    private readonly timeoutMs: number,
  ) {}

  replace(grant: StreamAccessGrant, expiresAt: number): void {
    this.id = grant.id;
    this.proof = grant.proof;
    this.ticket = grant.ticket;
    this.expiresAt = expiresAt;
    this.refreshAt = Date.now() + Math.max(1_000, (grant.seconds - 15) * 1_000);
    this.active = true;
  }

  async headersFor(url: URL): Promise<HeadersInit | undefined> {
    if (!this.active || url.origin !== this.embedUrl.origin) return undefined;
    await this.ensureFresh();
    return {
      'X-Stream-Proof': this.proof,
      'X-Stream-Ticket': this.ticket,
    };
  }

  private async ensureFresh(): Promise<void> {
    if (Date.now() < this.refreshAt) return;
    if (!this.renewPromise) {
      this.renewPromise = this.renew().finally(() => {
        this.renewPromise = undefined;
      });
    }
    await this.renewPromise;
  }

  private async renew(): Promise<void> {
    const secretBytes = webcrypto.getRandomValues(new Uint8Array(32));
    const commit = Buffer.from(await webcrypto.subtle.digest('SHA-256', secretBytes)).toString('hex');
    const secret = Buffer.from(secretBytes).toString('hex');
    const previousTicket = this.ticket;

    for (let turn = 1; turn <= 3; turn += 1) {
      const headers = new Headers(streamHeaders(this.embedUrl));
      headers.set('Content-Type', 'application/json');
      headers.set('X-Stream-Proof', this.proof);
      headers.set('X-Stream-Ticket', previousTicket);
      const response = await this.fetcher(this.embedUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'd2_renew',
          sid: this.id,
          g1_try: turn,
          g1: turn === 1 ? commit : secret,
          referrer: STREAMC_REFERRER,
          frame_origins: [new URL(STREAMC_REFERRER).origin],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        if (turn < 3 && (response.status === 408 || response.status === 409 || response.status >= 500)) continue;
        throw new Error('StreamC session renewal failed');
      }

      const payload = await response.json() as unknown;
      if (!isRecord(payload)
        || typeof payload.ticket !== 'string'
        || !/^[a-f0-9]{64}$/.test(payload.ticket)
        || payload.ticket === previousTicket
        || typeof payload.seconds !== 'number'
        || !Number.isInteger(payload.seconds)
        || payload.seconds <= 0
        || payload.seconds > 180
        || payload.expiresAt !== this.expiresAt) {
        throw new Error('StreamC session renewal returned an invalid ticket');
      }

      this.ticket = payload.ticket;
      this.refreshAt = Date.now() + Math.max(1_000, (payload.seconds - 15) * 1_000);
      return;
    }

    throw new Error('StreamC session renewal failed');
  }
}

function parseEmbedUrl(value: string): { url: URL; hash: string } | undefined {
  try {
    const url = new URL(value);
    const hash = url.searchParams.get('hash');
    if (!hash || !/^[a-f0-9]{32}$/i.test(hash)) {
      return undefined;
    }
    return { url, hash: hash.toLowerCase() };
  } catch {
    return undefined;
  }
}

function streamHeaders(embedUrl: URL): HeadersInit {
  return {
    Accept: 'application/json, text/plain, */*',
    Origin: embedUrl.origin,
    Referer: embedUrl.toString(),
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
  };
}

async function decryptBootstrap(payload: unknown, embedUrl: URL): Promise<unknown> {
  if (!isAesGcmEnvelope(payload)) return undefined;
  const additionalData = new TextEncoder().encode(`stream-bootstrap-v1\n${embedUrl.href}`);
  const keyMaterial = await webcrypto.subtle.digest('SHA-256', additionalData);
  return JSON.parse(await decryptAesGcm(payload, keyMaterial, additionalData));
}

async function decryptStreamPlaylist(playlist: string, videoHash: string): Promise<string> {
  const lines = playlist.trim().split(/\r?\n/);
  const match = /^#ENC-AESGCM;iv=([a-f0-9]{24})$/i.exec(lines[1] ?? '');
  if (lines.length !== 4 || lines[0] !== '#EXTM3U' || !match || lines[2] !== '#EXT-X-B65:0-138' || !/^[A-Za-z0-9+/]+={0,2}$/.test(lines[3] ?? '')) {
    throw new Error('Invalid encrypted playlist envelope');
  }

  const hmacKey = await webcrypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('stream-derive-v1'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const keyMaterial = await webcrypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(videoHash));
  const decrypted = await decryptAesGcm({ format: 'aesgcm-v1', iv: match[1], data: lines[3] }, keyMaterial);
  if (!decrypted.startsWith('#EXTM3U\n') && !decrypted.startsWith('#EXTM3U\r\n')) throw new Error('Decrypted value is not an HLS playlist');
  return decrypted;
}

async function decryptPlaylistForVideo(playlist: string, videoHash: string): Promise<string> {
  if (playlist.includes('#ENC-AESGCM') || playlist.includes('#EXT-X-B65')) {
    return decryptStreamPlaylist(playlist, videoHash);
  }
  if (!playlist.startsWith('#EXTM3U\n') && !playlist.startsWith('#EXTM3U\r\n')) {
    throw new Error('Expected an HLS playlist');
  }
  return playlist;
}

async function decryptAesGcm(envelope: AesGcmEnvelope, keyMaterial: BufferSource, additionalData?: Uint8Array): Promise<string> {
  const iv = Buffer.from(envelope.iv, 'hex');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  if (iv.length !== 12 || ciphertext.length <= 16) throw new Error('Invalid AES-GCM envelope');
  const key = await webcrypto.subtle.importKey('raw', keyMaterial, 'AES-GCM', false, ['decrypt']);
  const plaintext = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ciphertext);
  return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
}

function isAesGcmEnvelope(value: unknown): value is AesGcmEnvelope {
  return isRecord(value)
    && value.format === 'aesgcm-v1'
    && typeof value.iv === 'string'
    && /^[a-f0-9]{24}$/i.test(value.iv)
    && typeof value.data === 'string'
    && /^[A-Za-z0-9+/]+={0,2}$/.test(value.data);
}

function isStreamBootstrap(value: unknown, embedUrl: URL, videoHash: string): value is StreamBootstrap {
  return isRecord(value)
    && value.api === embedUrl.href
    && value.video === videoHash
    && (!('preissued' in value) || isRecord(value.preissued));
}

function validateGrant(value: unknown): PlaylistGrant | undefined {
  if (!isRecord(value)) return undefined;
  const { playlist: playlistValue, playlistFormat, issuedAt, expiresAt } = value;
  if (typeof playlistValue !== 'string'
    || typeof issuedAt !== 'number'
    || typeof expiresAt !== 'number'
    || !Number.isInteger(issuedAt)
    || !Number.isInteger(expiresAt)
    || expiresAt <= issuedAt
    || expiresAt - issuedAt > 86_400
    || expiresAt * 1_000 <= Date.now()) return undefined;

  try {
    const playlist = new URL(playlistValue);
    return {
      playlist: playlist.toString(),
      ...(typeof playlistFormat === 'string' ? { playlistFormat } : {}),
      issuedAt,
      expiresAt,
    };
  } catch {
    return undefined;
  }
}

function readAccessGrant(value: unknown, playlistFormat: string | undefined): StreamAccessGrant | undefined | null {
  if (!isRecord(value) || !('s02d' in value)) return undefined;
  const grant = value.s02d;
  if (!isRecord(grant)
    || typeof grant.id !== 'string'
    || !/^[a-f0-9]{32}$/.test(grant.id)
    || typeof grant.proof !== 'string'
    || !/^[a-f0-9]{64}$/.test(grant.proof)
    || typeof grant.ticket !== 'string'
    || !/^[a-f0-9]{64}$/.test(grant.ticket)
    || typeof grant.seconds !== 'number'
    || !Number.isInteger(grant.seconds)
    || grant.seconds <= 0
    || grant.seconds > 180
    || typeof grant.native !== 'boolean'
    || grant.native !== (playlistFormat === 'hls')) {
    return null;
  }
  return {
    id: grant.id,
    proof: grant.proof,
    ticket: grant.ticket,
    seconds: grant.seconds,
    native: grant.native,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
