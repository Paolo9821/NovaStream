import { DurableObject } from "cloudflare:workers";
import { PLANS, type PlanId } from "./_lib/plans";
import { expiryFor, readTerm, termCode, type Term } from "./_lib/terms";

/** Lifecycle of a licence as stored in the registry. */
export type StoredStatus = "active" | "suspended" | "revoked";

type LicenseRow = {
  device_id: string;
  status: string;
  plan: string;
  email: string;
  label: string;
  note: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  last_seen_at: number | null;
  order_id: string;
  amount_cents: number;
  source: string;
  /** How the current period was granted: "12m", "3m", "30d", "lifetime", "date" ('' on older rows). */
  term: string;
  /** Reseller whose panel shows this customer ('' = sold directly). */
  reseller_id: string;
  /** Private note written by that reseller. */
  reseller_note: string;
};

/** Discount or gift code created in the dashboard and typed by a buyer on the store. */
type PromoRow = {
  code: string;
  kind: string;
  value: number;
  applies_to: string;
  term: string;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  active: number;
  note: string;
  batch: string;
  created_at: number;
  reseller_id: string;
};

export type PromoKind = "percent" | "amount" | "gift";

export type PromoView = {
  code: string;
  kind: PromoKind;
  /** Percent off (1-100) or cents off, depending on the kind. Unused for gifts. */
  value: number;
  appliesTo: "all" | PlanId;
  /** Gift codes only: what the licence lasts. */
  term: Term | null;
  /** 0 means unlimited. */
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  active: boolean;
  note: string;
  batch: string;
  createdAt: number;
  /** Reseller the code belongs to ('' = the owner's). */
  resellerId: string;
};

export type RedemptionView = {
  id: string;
  code: string;
  deviceId: string;
  orderId: string;
  plan: string;
  discountCents: number;
  paidCents: number;
  email: string;
  createdAt: number;
  /** A revoked use switched its licence off and gave the use back to the code. */
  status: "active" | "revoked";
  revokedAt: number | null;
  resellerId: string;
};

type RedemptionRow = {
  id: string;
  code: string;
  device_id: string;
  order_id: string;
  plan: string;
  discount_cents: number;
  paid_cents: number;
  email: string;
  created_at: number;
  status: string;
  revoked_at: number | null;
  reseller_id: string;
};

function redemptionView(row: RedemptionRow): RedemptionView {
  return {
    id: row.id,
    code: row.code,
    deviceId: row.device_id,
    orderId: row.order_id,
    plan: row.plan,
    discountCents: row.discount_cents,
    paidCents: row.paid_cents,
    email: row.email,
    createdAt: row.created_at,
    status: row.status === "revoked" ? "revoked" : "active",
    revokedAt: row.revoked_at ?? null,
    resellerId: row.reseller_id ?? "",
  };
}

// ---- Resellers, audit log, device details -----------------------------------

type ResellerRow = {
  id: string;
  username: string;
  pass_hash: string;
  pass_salt: string;
  pass_version: number;
  twofa_secret: string;
  twofa_pending: string;
  twofa_last_step: number;
  credits: number;
  credits_added: number;
  credits_spent: number;
  disabled: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
};

export type ResellerView = {
  id: string;
  username: string;
  credits: number;
  creditsAdded: number;
  creditsSpent: number;
  twofaEnabled: boolean;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  stats: {
    licenses: number;
    liveLicenses: number;
    codes: number;
    codesUsed: number;
    redemptions: number;
    revokedRedemptions: number;
    revokes: number;
    restores: number;
  };
};

export type AuditEntry = {
  id: number;
  createdAt: number;
  actorType: "admin" | "reseller" | "system";
  actorId: string;
  actorName: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  ip: string;
};

export type DeviceInfoView = {
  /** tv · phone · tablet · '' when the app did not say. */
  kind: string;
  manufacturer: string;
  model: string;
  os: string;
  appVersion: string;
  userAgent: string;
  updatedAt: number;
};

type DeviceInfoRow = {
  device_id: string;
  mac: string;
  kind: string;
  manufacturer: string;
  model: string;
  os: string;
  app_version: string;
  user_agent: string;
  updated_at: number;
};

const MAX_AUDIT_KEPT = 50_000;

/** Note written on a licence a reseller switched off, so only such a one can be switched back by them. */
const RESELLER_REVOKE_NOTE = "Revocata dal rivenditore";

/** A reseller who cancels a licence within this window gets its credits back in full; later, they are lost. */
const RESELLER_REFUND_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;

/** What cancelling a reseller's licence would give back right now. */
export type ResellerRefund = { credits: number; until: number | null };

const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

/** What a code is worth on a given plan, as shown on the store before paying. */
export type PromoQuote =
  | {
      ok: true;
      code: string;
      kind: PromoKind;
      plan: PlanId;
      listCents: number;
      discountCents: number;
      finalCents: number;
      /** Gift codes only. */
      term: Term | null;
    }
  | { ok: false; error: string };

/** Characters of generated codes: no 0/O, 1/I/L, so they read well aloud and on paper. */
const CODE_ALPHABET = "ACDEFGHJKMNPQRTUVWXYZ2345679";

/** Stripe refuses card payments under 50 cents. */
const MIN_CHARGE_CENTS = 50;

/** Wrong codes tolerated per address before the store stops answering for a while. */
const MAX_PROMO_FAILURES = 15;
const PROMO_WINDOW_MS = 10 * 60 * 1000;

function randomCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  return `NOVA-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Codes are compared case- and space-insensitively. */
export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "").slice(0, 40);
}

function promoView(row: PromoRow): PromoView {
  return {
    code: row.code,
    kind: row.kind as PromoKind,
    value: row.value,
    appliesTo: (row.applies_to === "annual" || row.applies_to === "lifetime" ? row.applies_to : "all") as
      | "all"
      | PlanId,
    term: row.term ? readTermLoose(row.term) : null,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at,
    active: row.active === 1,
    note: row.note,
    batch: row.batch,
    createdAt: row.created_at,
    resellerId: row.reseller_id ?? "",
  };
}

/** Like readTerm, but keeps fixed dates already in the past (stored codes may be old). */
function readTermLoose(raw: string): Term | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.kind === "date") return { kind: "date", expiresAt: Number(parsed.expiresAt) };
    return readTerm(parsed);
  } catch {
    return null;
  }
}

/**
 * First contact of a device, kept server-side so the free window cannot be
 * restarted by wiping the app's data or reinstalling it.
 */
type TrialRow = {
  trial_id: string;
  started_at: number;
  last_seen_at: number;
  installs: number;
};

/** Length of the free window, mirroring the constant compiled into the app. */
const TRIAL_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A device inside (or just out of) its free window, as listed in the dashboard. */
export type TrialView = {
  deviceId: string;
  aliases: string[];
  startedAt: number;
  lastSeenAt: number;
  /** How many times the app was installed again on this same device. */
  installs: number;
  expiresAt: number;
  expired: boolean;
  /** True once the device bought a licence, so it is no longer a prospect. */
  converted: boolean;
};

/** One settled purchase, kept so the revenue history survives everything else. */
export type OrderView = {
  orderId: string;
  deviceId: string;
  plan: string;
  amountCents: number;
  currency: string;
  email: string;
  createdAt: number;
  /** The "I tried the app for 7 days" tick on the store, null for manual or older orders. */
  consent: OrderConsent | null;
};

/** Evidence of the pre-purchase confirmation, kept for payment disputes. */
export type OrderConsent = {
  /** When the buyer ticked the box (browser time, sanity-checked by the server). */
  acceptedAt: number;
  /** When the server received it, on its own clock. */
  recordedAt: number;
  ip: string;
  userAgent: string;
  lang: string;
  /** The exact sentence the buyer confirmed, in the language they read it. */
  text: string;
};

/** Unpaid checkouts keep their confirmation this long, then it is dropped. */
const PENDING_CONSENT_MS = 30 * 24 * 60 * 60 * 1000;

/** Lifecycle of a support request as seen in the dashboard. */
export type TicketStatus = "new" | "open" | "closed";

type TicketRow = {
  id: string;
  created_at: number;
  updated_at: number;
  email: string;
  device_id: string;
  topic: string;
  message: string;
  status: string;
  lang: string;
  reply_note: string;
};

export type TicketView = {
  id: string;
  createdAt: number;
  updatedAt: number;
  email: string;
  deviceId: string;
  topic: string;
  message: string;
  status: TicketStatus;
  lang: string;
  note: string;
  /** Filled in when the device id matches a licence we already know about. */
  license: {
    status: StoredStatus;
    plan: string;
    expiresAt: number | null;
    expired: boolean;
  } | null;
};

export type LicenseView = {
  deviceId: string;
  /** Other identifiers that unlock this same licence (typically the MAC). */
  aliases: string[];
  status: StoredStatus;
  plan: string;
  email: string;
  label: string;
  note: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  lastSeenAt: number | null;
  orderId: string;
  amountCents: number;
  source: string;
  term: string;
  expired: boolean;
  resellerId: string;
  resellerNote: string;
  /** What the app last said about the hardware, admin only. */
  device: DeviceInfoView | null;
};

/** Wrong logins tolerated before the dashboard locks itself for a while. */
const MAX_LOGIN_FAILURES = 6;

const LOCKOUT_MS = 10 * 60 * 1000;

/** Wrong attempts older than this stop counting: a typo last week is not an attack. */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** Support requests accepted per minute across the whole site, to blunt spam floods. */
const MAX_TICKETS_PER_MINUTE = 12;

/** Oldest requests are dropped past this, so storage cannot grow without bound. */
const MAX_TICKETS_KEPT = 500;

/** Playlists one device can hold through the website, a guard against abuse. */
const MAX_DEVICE_PLAYLISTS = 20;

/** Wrong device keys tolerated before that device refuses the website for a while. */
const MAX_KEY_FAILURES = 8;

const KEY_LOCKOUT_MS = 15 * 60 * 1000;

/** A licence can be moved by its owner once in this period; the dashboard is not limited. */
const TRANSFER_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** Wrong old-device proofs (key or email) tolerated per address and per licence. */
const MAX_TRANSFER_FAILURES = 6;
const TRANSFER_WINDOW_MS = 30 * 60 * 1000;

export type TransferView = {
  id: string;
  fromId: string;
  toId: string;
  method: string;
  plan: string;
  email: string;
  createdAt: number;
};

type TransferOutcome =
  | {
      ok: true;
      fromId: string;
      toId: string;
      plan: string;
      expiresAt: number | null;
      email: string;
      method: string;
    }
  | { ok: false; error: string; retryInSeconds?: number };

/** Same look-alike-free alphabet as the CAPTCHA: nothing to confuse on a TV. */
const KEY_ALPHABET = "ACDEFHJKLMNPQRTUVWXY23456789";

const KEY_LENGTH = 6;

/** A website key lives five minutes at most, and dies earlier the moment it is used. */
const KEY_TTL_MS = 5 * 60 * 1000;

/** A website session opened with a key ends after this much inactivity... */
const SESSION_IDLE_MS = 15 * 60 * 1000;

/** ...and in any case after this long, however active it is. */
const SESSION_MAX_MS = 60 * 60 * 1000;

type DeviceRow = {
  device_id: string;
  mac: string;
  device_key: string;
  created_at: number;
  last_seen_at: number;
  key_failures: number;
  locked_until: number;
  key_issued_at: number;
  last_open_at: number;
};

type DeviceSessionRow = {
  token_hash: string;
  device_id: string;
  created_at: number;
  last_used_at: number;
  expires_at: number;
};

type AuthFailure = { ok: false; error: string; retryInSeconds?: number };

type DevicePlaylistRow = {
  id: string;
  device_id: string;
  name: string;
  type: string;
  host: string;
  sealed: string;
  origin: string;
  status: string;
  created_at: number;
  updated_at: number;
};

/**
 * A playlist as the website shows it. Credentials are never part of this: the
 * page only ever sees a name, the kind and the server host.
 */
export type DevicePlaylistView = {
  id: string;
  name: string;
  type: "m3u" | "xtream";
  host: string;
  /** pending: waiting for the device · installed: on it · deleting: being removed. */
  status: "pending" | "installed" | "deleting";
  origin: "web" | "app";
  createdAt: number;
};

/** What the app reports about a playlist it holds, never with credentials. */
type ReportedPlaylist = { id: string; name: string; type: string; host: string };

function newDeviceKey(): string {
  const bytes = new Uint8Array(KEY_LENGTH);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => KEY_ALPHABET[b % KEY_ALPHABET.length]).join("");
}

function reportedOf(body: Record<string, unknown>): ReportedPlaylist[] {
  if (!Array.isArray(body.playlists)) return [];
  return body.playlists
    .slice(0, 100)
    .map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      return {
        id: String(item.id ?? "").trim().slice(0, 64),
        name: String(item.name ?? "").trim().slice(0, 80),
        type: String(item.type ?? "").toLowerCase() === "xtream" ? "xtream" : "m3u",
        host: String(item.host ?? "").trim().slice(0, 120),
      };
    })
    .filter((item) => item.id.length > 0);
}

/** Drops blanks and duplicates while keeping the caller's order of preference. */
function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/**
 * Every name a device answers to, most specific first: the id the app sends,
 * then the MAC and any other identifier the Worker passed along.
 */
function identifiersOf(body: Record<string, unknown>): string[] {
  const extra = Array.isArray(body.identifiers) ? body.identifiers.map((value) => String(value)) : [];
  return unique([String(body.deviceId ?? ""), String(body.mac ?? ""), ...extra]);
}

function toView(row: LicenseRow, aliases: string[] = []): LicenseView {
  const expired = row.expires_at !== null && row.expires_at < Date.now();
  return {
    deviceId: row.device_id,
    aliases,
    status: row.status as StoredStatus,
    plan: row.plan,
    email: row.email,
    label: row.label,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
    orderId: row.order_id,
    amountCents: row.amount_cents,
    source: row.source,
    term: row.term || (row.plan === "lifetime" ? "lifetime" : "12m"),
    expired,
    resellerId: row.reseller_id ?? "",
    resellerNote: row.reseller_note ?? "",
    device: null,
  };
}

/**
 * Single global instance holding every licence and every settled order.
 * The Worker is the only caller; nothing here is reachable from the Internet
 * without passing through the entrypoint's auth checks first.
 */
export class Registry extends DurableObject {
  /** Wrong promo codes per address; kept in memory only, a restart simply forgives. */
  private promoFailures = new Map<string, { count: number; since: number }>();

  /** Wrong transfer proofs per address and per licence; in memory, like the promo brake. */
  private transferFailures = new Map<string, { count: number; since: number }>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS licenses (
        device_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        plan TEXT NOT NULL DEFAULT 'annual',
        email TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        last_seen_at INTEGER,
        order_id TEXT NOT NULL DEFAULT '',
        amount_cents INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'stripe'
      )
    `);
    try {
      this.ctx.storage.sql.exec("ALTER TABLE licenses ADD COLUMN term TEXT NOT NULL DEFAULT ''");
    } catch {
      /* column already there */
    }
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS promo_codes (
        code TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 0,
        applies_to TEXT NOT NULL DEFAULT 'all',
        term TEXT NOT NULL DEFAULT '',
        max_uses INTEGER NOT NULL DEFAULT 1,
        used_count INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        active INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        batch TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `);
    // Kept even when the code itself is deleted, so the history stays readable.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS promo_redemptions (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        device_id TEXT NOT NULL,
        order_id TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL DEFAULT '',
        discount_cents INTEGER NOT NULL DEFAULT 0,
        paid_cents INTEGER NOT NULL DEFAULT 0,
        email TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON promo_redemptions (code)",
    );
    // A device is known by two names: the MAC printed on the box (what customers
    // type on the site) and the ANDROID_ID the app sends. Whichever one paid for
    // the licence, both must open it — that is what this table records.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS device_aliases (
        alias TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_device_aliases_device ON device_aliases (device_id)",
    );
    // The free window is anchored here rather than on the device: local storage
    // disappears with an uninstall, and a customer who reinstalls would
    // otherwise be handed a brand-new trial every time.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS trials (
        trial_id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        installs INTEGER NOT NULL DEFAULT 1
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS trial_aliases (
        alias TEXT PRIMARY KEY,
        trial_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_trial_aliases_trial ON trial_aliases (trial_id)",
    );
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        device_id TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT 'other',
        message TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        lang TEXT NOT NULL DEFAULT '',
        reply_note TEXT NOT NULL DEFAULT ''
      )
    `);
    // Devices that can be managed from the website. The key is shown inside the
    // app and asked for on the site, so knowing a MAC alone opens nothing.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        mac TEXT NOT NULL DEFAULT '',
        device_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        key_failures INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_devices_mac ON devices (mac)");
    // Added with the rotating key: older rows start at 0, i.e. already expired.
    for (const column of ["key_issued_at", "last_open_at"]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE devices ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
      } catch {
        /* column already there */
      }
    }
    // The website never keeps the key: using it opens a short session instead,
    // stored here only as a hash. One session per device at a time.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS device_sessions (
        token_hash TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    // `sealed` holds the encrypted credentials of a playlist sent from the site
    // only until the device has collected it; it is blanked right after.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS device_playlists (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'm3u',
        host TEXT NOT NULL DEFAULT '',
        sealed TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'web',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_device_playlists_device ON device_playlists (device_id)",
    );
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS captcha_used (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        plan TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `);
    // One row per checkout opened on the store; it becomes part of the order
    // once Stripe confirms the payment (session id = order id).
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS checkout_consents (
        session_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL DEFAULT '',
        accepted_at INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL,
        ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        lang TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT ''
      )
    `);
    // Every licence move, kept for the dashboard and for the once-a-week limit.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS license_transfers (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        method TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_license_transfers_to ON license_transfers (to_id)",
    );
    // Resellers: each one sees only the customers tied to their id.
    const addColumn = (sql: string) => {
      try {
        this.ctx.storage.sql.exec(sql);
      } catch {
        /* column already there */
      }
    };
    addColumn("ALTER TABLE licenses ADD COLUMN reseller_id TEXT NOT NULL DEFAULT ''");
    addColumn("ALTER TABLE licenses ADD COLUMN reseller_note TEXT NOT NULL DEFAULT ''");
    addColumn("ALTER TABLE promo_codes ADD COLUMN reseller_id TEXT NOT NULL DEFAULT ''");
    addColumn("ALTER TABLE promo_redemptions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    addColumn("ALTER TABLE promo_redemptions ADD COLUMN revoked_at INTEGER");
    addColumn("ALTER TABLE promo_redemptions ADD COLUMN reseller_id TEXT NOT NULL DEFAULT ''");
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS resellers (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        pass_hash TEXT NOT NULL,
        pass_salt TEXT NOT NULL,
        pass_version INTEGER NOT NULL DEFAULT 1,
        twofa_secret TEXT NOT NULL DEFAULT '',
        twofa_pending TEXT NOT NULL DEFAULT '',
        twofa_last_step INTEGER NOT NULL DEFAULT 0,
        credits INTEGER NOT NULL DEFAULT 0,
        credits_added INTEGER NOT NULL DEFAULT 0,
        credits_spent INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER
      )
    `);
    // Every credit a reseller spent on a licence, so a cancellation knows what to give back.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS reseller_charges (
        id TEXT PRIMARY KEY,
        reseller_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        credits INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        refunded_at INTEGER
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_reseller_charges_device ON reseller_charges (device_id)",
    );
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL DEFAULT '',
        actor_name TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '{}',
        ip TEXT NOT NULL DEFAULT ''
      )
    `);
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log (actor_type, actor_id)");
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS device_info (
        device_id TEXT PRIMARY KEY,
        mac TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT '',
        manufacturer TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      )
    `);
  }

  /** Stores a checkout confirmation and forgets the ones whose checkout was never paid. */
  private saveConsent(body: Record<string, unknown>): { ok: boolean } {
    const sessionId = String(body.sessionId ?? "").trim();
    if (!sessionId) return { ok: false };
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO checkout_consents
         (session_id, device_id, plan, accepted_at, recorded_at, ip, user_agent, lang, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
      sessionId,
      String(body.deviceId ?? ""),
      String(body.plan ?? ""),
      Number(body.acceptedAt ?? now),
      Number(body.recordedAt ?? now),
      String(body.ip ?? ""),
      String(body.userAgent ?? ""),
      String(body.lang ?? ""),
      String(body.text ?? ""),
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM checkout_consents
       WHERE recorded_at < ? AND session_id NOT IN (SELECT order_id FROM orders)`,
      now - PENDING_CONSENT_MS,
    );
    return { ok: true };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};

    switch (url.pathname) {
      case "/status":
        return Response.json(this.status(identifiersOf(body), body.fresh === true));
      case "/issue":
        return Response.json(this.issue(body));
      case "/consent-save":
        return Response.json(this.saveConsent(body));
      case "/order-seen":
        return Response.json({ known: this.orderKnown(String(body.orderId ?? "")) });
      case "/list":
        return Response.json({
          licenses: this.list(true),
          stats: this.stats(),
          trials: this.trialList(),
          orders: this.orderHistory(),
        });
      case "/set-status":
        return Response.json(
          this.setStatus(String(body.deviceId ?? ""), String(body.status ?? "") as StoredStatus, String(body.note ?? "")),
        );
      case "/extend":
        return Response.json(this.extend(String(body.deviceId ?? ""), Number(body.days ?? 0)));
      case "/set-term":
        return Response.json(this.setTerm(String(body.deviceId ?? ""), readTerm(body.term)));
      case "/promo-quote":
        return Response.json(
          this.promoQuoteGuarded(String(body.ip ?? ""), normalizeCode(String(body.code ?? "")), String(body.plan ?? "")),
        );
      case "/promo-redeem":
        return Response.json(this.promoRedeemFree(body));
      case "/promo-record-paid":
        return Response.json(this.promoRecordPaid(body));
      case "/promo-list":
        return Response.json({ codes: this.promoList(), redemptions: this.redemptionList() });
      case "/promo-create":
        return Response.json(this.promoCreate(body));
      case "/promo-toggle":
        this.ctx.storage.sql.exec(
          "UPDATE promo_codes SET active = ? WHERE code = ?",
          body.active === true ? 1 : 0,
          normalizeCode(String(body.code ?? "")),
        );
        return Response.json({ ok: true });
      case "/promo-remove":
        this.ctx.storage.sql.exec("DELETE FROM promo_codes WHERE code = ?", normalizeCode(String(body.code ?? "")));
        return Response.json({ ok: true });
      case "/promo-update":
        return Response.json(this.promoUpdate(body));
      case "/redemption-revoke":
        return Response.json(this.redemptionRevoke(String(body.id ?? ""), String(body.resellerId ?? "")));
      case "/redemption-restore":
        return Response.json(this.redemptionRestore(String(body.id ?? ""), String(body.resellerId ?? "")));
      case "/redemption-email":
        return Response.json(this.redemptionEmail(String(body.id ?? ""), String(body.email ?? "")));
      case "/audit":
        this.audit(body);
        return Response.json({ ok: true });
      case "/logs":
        return Response.json({ entries: this.logs(body) });
      case "/device-info":
        this.saveDeviceInfo(body);
        return Response.json({ ok: true });
      case "/reseller-auth":
        return Response.json({ reseller: this.resellerAuth(body) });
      case "/reseller-twofa":
        return Response.json(this.resellerTwofa(body));
      case "/reseller-list":
        return Response.json({ resellers: this.resellerList() });
      case "/reseller-create":
        return Response.json(this.resellerCreate(body));
      case "/reseller-update":
        return Response.json(this.resellerUpdate(body));
      case "/reseller-reset-2fa":
        return Response.json(this.resellerResetTwofa(String(body.id ?? "")));
      case "/reseller-delete":
        return Response.json(this.resellerDelete(String(body.id ?? "")));
      case "/reseller-credits":
        return Response.json(this.resellerCredits(String(body.id ?? ""), Number(body.delta ?? 0)));
      case "/reseller-disable":
        return Response.json(this.resellerDisable(String(body.id ?? ""), body.disabled === true));
      case "/assign-reseller":
        return Response.json(this.assignReseller(body));
      case "/reseller-data":
        return Response.json(this.resellerData(String(body.resellerId ?? "")));
      case "/reseller-activate":
        return Response.json(this.resellerActivate(body));
      case "/device-lookup":
        return Response.json(this.deviceLookup(String(body.identifier ?? "")));
      case "/reseller-code-create":
        return Response.json(this.resellerCodeCreate(body));
      case "/reseller-note":
        return Response.json(this.resellerNote(body));
      case "/reseller-license-status":
        return Response.json(this.resellerLicenseStatus(body));
      case "/reseller-license-cancel":
        return Response.json(this.resellerLicenseCancel(body));
      case "/update":
        return Response.json(
          this.updateDetails(String(body.deviceId ?? ""), String(body.label ?? ""), String(body.email ?? "")),
        );
      case "/remove": {
        const deviceId = String(body.deviceId ?? "");
        this.ctx.storage.sql.exec("DELETE FROM licenses WHERE device_id = ?", deviceId);
        // Free the MAC too, otherwise it would keep pointing at a deleted licence.
        this.ctx.storage.sql.exec(
          "DELETE FROM device_aliases WHERE device_id = ? OR alias = ?",
          deviceId,
          deviceId,
        );
        return Response.json({ ok: true });
      }
      case "/settings-get":
        return Response.json({ value: this.setting(String(body.key ?? "")) });
      case "/settings-put":
        this.putSetting(String(body.key ?? ""), String(body.value ?? ""));
        return Response.json({ ok: true });
      case "/login-guard":
        return Response.json(this.loginGuard(String(body.action ?? "check"), String(body.key ?? "login")));
      case "/ticket-create":
        return Response.json(this.createTicket(body));
      case "/ticket-list":
        return Response.json({ tickets: this.tickets(), openCount: this.openTicketCount() });
      case "/ticket-status":
        return Response.json(
          this.setTicketStatus(String(body.id ?? ""), String(body.status ?? "") as TicketStatus, String(body.note ?? "")),
        );
      case "/ticket-remove":
        this.ctx.storage.sql.exec("DELETE FROM tickets WHERE id = ?", String(body.id ?? ""));
        return Response.json({ ok: true });
      case "/device-sync":
        return Response.json(
          this.deviceSync(String(body.deviceId ?? ""), String(body.mac ?? ""), reportedOf(body)),
        );
      case "/device-open":
        return Response.json(
          this.deviceOpen(String(body.identifier ?? ""), String(body.key ?? ""), String(body.sessionHash ?? "")),
        );
      case "/device-view":
        return Response.json(this.deviceView(String(body.identifier ?? ""), String(body.sessionHash ?? "")));
      case "/device-playlist-add":
        return Response.json(this.devicePlaylistAdd(body));
      case "/device-playlist-remove":
        return Response.json(
          this.devicePlaylistRemove(
            String(body.identifier ?? ""),
            String(body.sessionHash ?? ""),
            String(body.id ?? ""),
          ),
        );
      case "/license-transfer":
        return Response.json(this.licenseTransfer(body));
      case "/transfer-list":
        return Response.json({ transfers: this.transferList() });
      case "/captcha-burn":
        return Response.json({
          fresh: this.burnCaptcha(String(body.nonce ?? ""), Number(body.expiresAt ?? 0)),
        });
      default:
        return new Response("not found", { status: 404 });
    }
  }

  /** Small key/value store for dashboard security settings (2FA, lockout). */
  private setting(key: string): string {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? "";
  }

  private putSetting(key: string, value: string): void {
    if (!key) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  /**
   * Brute-force brake on the dashboard login. After [MAX_LOGIN_FAILURES] wrong
   * attempts the door stays shut for a few minutes, counted server-side so it
   * cannot be bypassed by clearing the browser.
   */
  private loginGuard(action: string, rawKey = "login"): { blocked: boolean; retryInSeconds: number; failures: number } {
    // "login" is the owner's door; each reseller name has its own.
    const key = rawKey.replace(/[^a-z0-9._-]/gi, "").slice(0, 48) || "login";
    const now = Date.now();
    const lockedUntil = Number(this.setting(`${key}_locked_until`)) || 0;
    const lastFailure = Number(this.setting(`${key}_last_failure`)) || 0;
    const stale = now - lastFailure > FAILURE_WINDOW_MS;
    const failures = stale ? 0 : Number(this.setting(`${key}_failures`)) || 0;

    if (action === "reset") {
      this.putSetting(`${key}_failures`, "0");
      this.putSetting(`${key}_locked_until`, "0");
      return { blocked: false, retryInSeconds: 0, failures: 0 };
    }

    if (action === "fail") {
      const next = failures + 1;
      this.putSetting(`${key}_last_failure`, String(now));
      this.putSetting(`${key}_failures`, String(next));
      if (next >= MAX_LOGIN_FAILURES) {
        this.putSetting(`${key}_locked_until`, String(now + LOCKOUT_MS));
        this.putSetting(`${key}_failures`, "0");
        return { blocked: true, retryInSeconds: Math.ceil(LOCKOUT_MS / 1000), failures: next };
      }
      return { blocked: false, retryInSeconds: 0, failures: next };
    }

    if (lockedUntil > now) {
      return { blocked: true, retryInSeconds: Math.ceil((lockedUntil - now) / 1000), failures };
    }
    return { blocked: false, retryInSeconds: 0, failures };
  }

  /**
   * Stores one support request. Everything arrives already trimmed and length
   * limited by the Worker; here we only guard against flooding.
   */
  private createTicket(body: Record<string, unknown>): { ok: boolean; id?: string; error?: string } {
    const now = Date.now();
    const recent = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE created_at > ?", now - 60_000)
      .toArray()[0]?.n ?? 0;
    if (recent >= MAX_TICKETS_PER_MINUTE) {
      return { ok: false, error: "too many requests" };
    }

    const id = `t_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO tickets (id, created_at, updated_at, email, device_id, topic, message, status, lang, reply_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, '')`,
      id,
      now,
      now,
      String(body.email ?? ""),
      String(body.deviceId ?? ""),
      String(body.topic ?? "other"),
      String(body.message ?? ""),
      String(body.lang ?? ""),
    );

    // Keep the table bounded: closed and oldest requests fall off the end.
    this.ctx.storage.sql.exec(
      `DELETE FROM tickets WHERE id IN (
         SELECT id FROM tickets ORDER BY created_at DESC LIMIT -1 OFFSET ?
       )`,
      MAX_TICKETS_KEPT,
    );
    return { ok: true, id };
  }

  // ---- Playlists managed from the website ---------------------------------

  private deviceById(deviceId: string): DeviceRow | null {
    if (!deviceId) return null;
    return (
      this.ctx.storage.sql.exec<DeviceRow>("SELECT * FROM devices WHERE device_id = ?", deviceId).toArray()[0] ??
      null
    );
  }

  /** Customers type whichever name they have: the MAC or the device id. */
  private deviceByIdentifier(identifier: string): DeviceRow | null {
    if (!identifier) return null;
    return (
      this.deviceById(identifier) ??
      this.ctx.storage.sql
        .exec<DeviceRow>("SELECT * FROM devices WHERE mac = ? ORDER BY last_seen_at DESC LIMIT 1", identifier)
        .toArray()[0] ??
      null
    );
  }

  private keyIsLive(device: DeviceRow, now: number): boolean {
    return Boolean(device.device_key) && device.key_issued_at > 0 && now - device.key_issued_at < KEY_TTL_MS;
  }

  /** Draws a fresh key, never the same as the one it replaces. */
  private rotateKey(device: DeviceRow, now: number): { key: string; issuedAt: number } {
    let key = newDeviceKey();
    while (key === device.device_key) key = newDeviceKey();
    this.ctx.storage.sql.exec(
      "UPDATE devices SET device_key = ?, key_issued_at = ? WHERE device_id = ?",
      key,
      now,
      device.device_id,
    );
    return { key, issuedAt: now };
  }

  /**
   * Checks the key typed on the website and, when it is right, burns it on the
   * spot and opens a session for that browser instead. A wrong key counts
   * against that device only, and too many of them shut the door for a while,
   * so the key cannot be guessed by trying. Unknown devices, wrong keys and
   * expired or already used keys all get the same answer.
   */
  private openWithKey(
    identifier: string,
    key: string,
    sessionHash: string,
  ): { ok: true; device: DeviceRow } | AuthFailure {
    const device = this.deviceByIdentifier(identifier);
    if (!device || !sessionHash) return { ok: false, error: "wrong device or key" };
    const now = Date.now();
    const checked = this.verifyKey(device, key, now);
    if (!checked.ok) return checked;
    this.ctx.storage.sql.exec(
      "UPDATE devices SET last_open_at = ? WHERE device_id = ?",
      now,
      device.device_id,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM device_sessions WHERE device_id = ? OR expires_at < ? OR created_at < ?",
      device.device_id,
      now,
      now - SESSION_MAX_MS,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO device_sessions (token_hash, device_id, created_at, last_used_at, expires_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(token_hash) DO NOTHING`,
      sessionHash,
      device.device_id,
      now,
      now,
      now + SESSION_IDLE_MS,
    );
    return { ok: true, device };
  }

  /**
   * Checks a key typed on the website against the one the app shows right now.
   * A right key is burnt on the spot; wrong ones count against that device only.
   */
  private verifyKey(device: DeviceRow, key: string, now: number): { ok: true } | AuthFailure {
    if (device.locked_until > now) {
      return {
        ok: false,
        error: "too many attempts",
        retryInSeconds: Math.ceil((device.locked_until - now) / 1000),
      };
    }
    const typed = key.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (typed === device.device_key && !this.keyIsLive(device, now)) {
      // The right key, just too late: not a guess, so it is not held against anyone.
      this.rotateKey(device, now);
      return { ok: false, error: "wrong device or key" };
    }
    if (typed !== device.device_key) {
      const failures = device.key_failures + 1;
      const locked = failures >= MAX_KEY_FAILURES;
      this.ctx.storage.sql.exec(
        "UPDATE devices SET key_failures = ?, locked_until = ? WHERE device_id = ?",
        locked ? 0 : failures,
        locked ? now + KEY_LOCKOUT_MS : 0,
        device.device_id,
      );
      if (locked) {
        return { ok: false, error: "too many attempts", retryInSeconds: Math.ceil(KEY_LOCKOUT_MS / 1000) };
      }
      return { ok: false, error: "wrong device or key" };
    }

    // Single use: the key dies the moment it is accepted.
    this.rotateKey(device, now);
    this.ctx.storage.sql.exec("UPDATE devices SET key_failures = 0 WHERE device_id = ?", device.device_id);
    return { ok: true };
  }

  /** Lets a browser that already used a key keep working until its session ends. */
  private authorizeSession(identifier: string, sessionHash: string): { ok: true; device: DeviceRow } | AuthFailure {
    const expired: AuthFailure = { ok: false, error: "session expired" };
    if (!sessionHash) return expired;
    const now = Date.now();
    const row = this.ctx.storage.sql
      .exec<DeviceSessionRow>("SELECT * FROM device_sessions WHERE token_hash = ?", sessionHash)
      .toArray()[0];
    if (!row) return expired;
    if (row.expires_at < now || now - row.created_at > SESSION_MAX_MS) {
      this.ctx.storage.sql.exec("DELETE FROM device_sessions WHERE token_hash = ?", sessionHash);
      return expired;
    }
    const device = this.deviceById(row.device_id);
    if (!device) return expired;
    if (identifier && identifier !== device.device_id && identifier !== device.mac) return expired;
    this.ctx.storage.sql.exec(
      "UPDATE device_sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?",
      now,
      Math.min(now + SESSION_IDLE_MS, row.created_at + SESSION_MAX_MS),
      sessionHash,
    );
    return { ok: true, device };
  }

  private devicePlaylists(deviceId: string): DevicePlaylistView[] {
    return this.ctx.storage.sql
      .exec<DevicePlaylistRow>(
        "SELECT * FROM device_playlists WHERE device_id = ? ORDER BY created_at",
        deviceId,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type === "xtream" ? "xtream" : "m3u",
        host: row.host,
        status: row.status === "installed" || row.status === "deleting" ? row.status : "pending",
        origin: row.origin === "app" ? "app" : "web",
        createdAt: row.created_at,
      }));
  }

  /**
   * Called by the app. Registers the device on first contact, reconciles what
   * it holds with what the website asked for, and hands back the playlists to
   * install and the ones to remove. The app calls it again after applying the
   * answer, which is what confirms the delivery and wipes the credentials here.
   */
  private deviceSync(
    deviceId: string,
    mac: string,
    reported: ReportedPlaylist[],
  ): {
    ok: boolean;
    key: string;
    keyExpiresAt: number;
    lastOpenAt: number;
    serverTime: number;
    install: { id: string; sealed: string }[];
    remove: string[];
  } {
    if (!deviceId) {
      return { ok: false, key: "", keyExpiresAt: 0, lastOpenAt: 0, serverTime: Date.now(), install: [], remove: [] };
    }
    const now = Date.now();
    let device = this.deviceById(deviceId);
    if (!device) {
      this.ctx.storage.sql.exec(
        `INSERT INTO devices (device_id, mac, device_key, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO NOTHING`,
        deviceId,
        mac,
        "",
        now,
        now,
      );
      device = this.deviceById(deviceId) as DeviceRow;
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE devices SET last_seen_at = ?, mac = CASE WHEN ? <> '' THEN ? ELSE mac END WHERE device_id = ?",
        now,
        mac,
        mac,
        deviceId,
      );
    }

    const rows = this.ctx.storage.sql
      .exec<DevicePlaylistRow>("SELECT * FROM device_playlists WHERE device_id = ?", deviceId)
      .toArray();
    const known = new Map(rows.map((row) => [row.id, row]));
    const reportedIds = new Set(reported.map((item) => item.id));

    for (const item of reported) {
      const row = known.get(item.id);
      if (!row) {
        // Added by hand inside the app: listed on the site so it can be removed there too.
        this.ctx.storage.sql.exec(
          `INSERT INTO device_playlists (id, device_id, name, type, host, sealed, origin, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, '', 'app', 'installed', ?, ?) ON CONFLICT(id) DO NOTHING`,
          item.id,
          deviceId,
          item.name,
          item.type,
          item.host,
          now,
          now,
        );
      } else if (row.status === "pending") {
        // The device has it now: the credentials have nothing left to do here.
        this.ctx.storage.sql.exec(
          "UPDATE device_playlists SET status = 'installed', sealed = '', updated_at = ? WHERE id = ?",
          now,
          item.id,
        );
      } else if (row.status === "installed" && (row.name !== item.name || row.host !== item.host)) {
        this.ctx.storage.sql.exec(
          "UPDATE device_playlists SET name = ?, host = ?, updated_at = ? WHERE id = ?",
          item.name,
          item.host,
          now,
          item.id,
        );
      }
    }

    for (const row of rows) {
      if (reportedIds.has(row.id)) continue;
      // Removed on the device (by hand, or because the site asked): forget it.
      if (row.status === "installed" || row.status === "deleting") {
        this.ctx.storage.sql.exec("DELETE FROM device_playlists WHERE id = ?", row.id);
      }
    }

    const install = rows
      .filter((row) => row.status === "pending" && !reportedIds.has(row.id) && row.sealed)
      .map((row) => ({ id: row.id, sealed: row.sealed }));
    const remove = rows
      .filter((row) => row.status === "deleting" && reportedIds.has(row.id))
      .map((row) => row.id);

    // Five minutes are up (or it has never had one): the screen gets a new key.
    const current = this.keyIsLive(device, now)
      ? { key: device.device_key, issuedAt: device.key_issued_at }
      : this.rotateKey(device, now);

    return {
      ok: true,
      key: current.key,
      keyExpiresAt: current.issuedAt + KEY_TTL_MS,
      lastOpenAt: device.last_open_at,
      serverTime: now,
      install,
      remove,
    };
  }

  private viewOf(device: DeviceRow): { ok: true; lastSeenAt: number; playlists: DevicePlaylistView[]; limit: number } {
    return {
      ok: true,
      lastSeenAt: device.last_seen_at,
      playlists: this.devicePlaylists(device.device_id),
      limit: MAX_DEVICE_PLAYLISTS,
    };
  }

  private deviceOpen(identifier: string, key: string, sessionHash: string) {
    const auth = this.openWithKey(identifier, key, sessionHash);
    if (!auth.ok) return auth;
    return { ...this.viewOf(auth.device), sessionExpiresAt: Date.now() + SESSION_IDLE_MS };
  }

  private deviceView(identifier: string, sessionHash: string) {
    const auth = this.authorizeSession(identifier, sessionHash);
    if (!auth.ok) return auth;
    return this.viewOf(auth.device);
  }

  private devicePlaylistAdd(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    retryInSeconds?: number;
    playlists?: DevicePlaylistView[];
  } {
    const auth = this.authorizeSession(String(body.identifier ?? ""), String(body.sessionHash ?? ""));
    if (!auth.ok) return auth;
    const deviceId = auth.device.device_id;
    const count =
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM device_playlists WHERE device_id = ?", deviceId)
        .toArray()[0]?.n ?? 0;
    if (count >= MAX_DEVICE_PLAYLISTS) return { ok: false, error: "too many playlists" };
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO device_playlists (id, device_id, name, type, host, sealed, origin, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'web', 'pending', ?, ?)`,
      String(body.id ?? ""),
      deviceId,
      String(body.name ?? ""),
      String(body.type ?? "m3u") === "xtream" ? "xtream" : "m3u",
      String(body.host ?? ""),
      String(body.sealed ?? ""),
      now,
      now,
    );
    return { ok: true, playlists: this.devicePlaylists(deviceId) };
  }

  /**
   * A playlist the device has not collected yet simply disappears. One already
   * on the device is flagged, and the app removes it at its next check.
   */
  private devicePlaylistRemove(identifier: string, sessionHash: string, id: string): {
    ok: boolean;
    error?: string;
    retryInSeconds?: number;
    playlists?: DevicePlaylistView[];
  } {
    const auth = this.authorizeSession(identifier, sessionHash);
    if (!auth.ok) return auth;
    const deviceId = auth.device.device_id;
    const row = this.ctx.storage.sql
      .exec<DevicePlaylistRow>("SELECT * FROM device_playlists WHERE id = ? AND device_id = ?", id, deviceId)
      .toArray()[0];
    if (row) {
      if (row.status === "pending") {
        this.ctx.storage.sql.exec("DELETE FROM device_playlists WHERE id = ?", id);
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE device_playlists SET status = 'deleting', updated_at = ? WHERE id = ?",
          Date.now(),
          id,
        );
      }
    }
    return { ok: true, playlists: this.devicePlaylists(deviceId) };
  }

  /** True the first time a CAPTCHA is used; any later attempt with it is refused. */
  private burnCaptcha(nonce: string, expiresAt: number): boolean {
    if (!nonce) return false;
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM captcha_used WHERE expires_at < ?", now);
    const seen = this.ctx.storage.sql.exec("SELECT nonce FROM captcha_used WHERE nonce = ?", nonce).toArray();
    if (seen.length > 0) return false;
    this.ctx.storage.sql.exec(
      "INSERT INTO captcha_used (nonce, expires_at) VALUES (?, ?)",
      nonce,
      Number.isFinite(expiresAt) && expiresAt > now ? expiresAt : now + 15 * 60 * 1000,
    );
    return true;
  }

  private openTicketCount(): number {
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tickets WHERE status <> 'closed'")
        .toArray()[0]?.n ?? 0
    );
  }

  /** Newest first, each one already matched against the licence registry. */
  private tickets(): TicketView[] {
    return this.ctx.storage.sql
      .exec<TicketRow>("SELECT * FROM tickets ORDER BY created_at DESC LIMIT 500")
      .toArray()
      .map((row) => {
        // Customers write whichever identifier they have to hand, so a ticket
        // quoting a MAC still shows the licence behind it.
        const license = row.device_id ? this.resolve([row.device_id]) : null;
        return {
          id: row.id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          email: row.email,
          deviceId: row.device_id,
          topic: row.topic,
          message: row.message,
          status: row.status as TicketStatus,
          lang: row.lang,
          note: row.reply_note,
          license: license
            ? {
                status: license.status as StoredStatus,
                plan: license.plan,
                expiresAt: license.expires_at,
                expired: license.expires_at !== null && license.expires_at < Date.now(),
              }
            : null,
        };
      });
  }

  private setTicketStatus(id: string, status: TicketStatus, note: string): { ok: boolean } {
    if (status !== "new" && status !== "open" && status !== "closed") return { ok: false };
    this.ctx.storage.sql.exec(
      "UPDATE tickets SET status = ?, reply_note = ?, updated_at = ? WHERE id = ?",
      status,
      note,
      Date.now(),
      id,
    );
    return { ok: true };
  }

  private find(deviceId: string): LicenseRow | null {
    if (!deviceId) return null;
    const rows = this.ctx.storage.sql
      .exec<LicenseRow>("SELECT * FROM licenses WHERE device_id = ?", deviceId)
      .toArray();
    return rows[0] ?? null;
  }

  /** Every extra name this licence answers to, newest last. */
  private aliasesOf(deviceId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ alias: string }>(
        "SELECT alias FROM device_aliases WHERE device_id = ? ORDER BY created_at",
        deviceId,
      )
      .toArray()
      .map((row) => row.alias);
  }

  private findByAlias(identifier: string): LicenseRow | null {
    if (!identifier) return null;
    const target = this.ctx.storage.sql
      .exec<{ device_id: string }>("SELECT device_id FROM device_aliases WHERE alias = ?", identifier)
      .toArray()[0]?.device_id;
    return target ? this.find(target) : null;
  }

  /**
   * Finds the licence behind any of the names a device answers to. A purchase
   * made against the MAC is therefore honoured when the app asks with its
   * ANDROID_ID, and the other way round.
   */
  private resolve(identifiers: string[]): LicenseRow | null {
    const ids = unique(identifiers);
    for (const id of ids) {
      const row = this.find(id);
      if (row) return row;
    }
    for (const id of ids) {
      const row = this.findByAlias(id);
      if (row) return row;
    }
    return null;
  }

  /**
   * Records the other names of a device the first time it presents them, so the
   * next lookup is a direct hit. First claim wins and is never reassigned: a MAC
   * copied from someone else's box cannot pull their licence onto a second
   * device, and an identifier that already owns a licence is left alone.
   */
  private link(deviceId: string, identifiers: string[]): void {
    const now = Date.now();
    for (const id of unique(identifiers)) {
      if (id === deviceId || this.find(id)) continue;
      this.ctx.storage.sql.exec(
        `INSERT INTO device_aliases (alias, device_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(alias) DO NOTHING`,
        id,
        deviceId,
        now,
      );
    }
  }

  private findTrial(identifiers: string[]): TrialRow | null {
    const ids = unique(identifiers);
    for (const id of ids) {
      const row = this.ctx.storage.sql
        .exec<TrialRow>("SELECT * FROM trials WHERE trial_id = ?", id)
        .toArray()[0];
      if (row) return row;
    }
    for (const id of ids) {
      const target = this.ctx.storage.sql
        .exec<{ trial_id: string }>("SELECT trial_id FROM trial_aliases WHERE alias = ?", id)
        .toArray()[0]?.trial_id;
      if (!target) continue;
      const row = this.ctx.storage.sql
        .exec<TrialRow>("SELECT * FROM trials WHERE trial_id = ?", target)
        .toArray()[0];
      if (row) return row;
    }
    return null;
  }

  /** Records the other names of a device so any of them finds the same trial. */
  private linkTrial(trialId: string, identifiers: string[]): void {
    const now = Date.now();
    for (const id of unique(identifiers)) {
      if (id === trialId) continue;
      this.ctx.storage.sql.exec(
        `INSERT INTO trial_aliases (alias, trial_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(alias) DO NOTHING`,
        id,
        trialId,
        now,
      );
    }
  }

  /**
   * Start of the free window for this device, created on first contact and never
   * moved afterwards. [fresh] is set by the app when it has no local record of
   * its own — a reinstall — and only bumps a counter, so the clock keeps running
   * from the original date instead of starting over.
   */
  private trial(identifiers: string[], fresh: boolean): { startedAt: number; installs: number } | null {
    const ids = unique(identifiers);
    if (ids.length === 0) return null;
    const now = Date.now();
    const existing = this.findTrial(ids);

    if (existing) {
      this.linkTrial(existing.trial_id, ids);
      const installs = existing.installs + (fresh ? 1 : 0);
      this.ctx.storage.sql.exec(
        "UPDATE trials SET last_seen_at = ?, installs = ? WHERE trial_id = ?",
        now,
        installs,
        existing.trial_id,
      );
      return { startedAt: existing.started_at, installs };
    }

    const trialId = ids[0];
    this.ctx.storage.sql.exec(
      `INSERT INTO trials (trial_id, started_at, last_seen_at, installs) VALUES (?, ?, ?, 1)
       ON CONFLICT(trial_id) DO NOTHING`,
      trialId,
      now,
      now,
    );
    this.linkTrial(trialId, ids);
    return { startedAt: now, installs: 1 };
  }

  private trialAliasesOf(trialId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ alias: string }>(
        "SELECT alias FROM trial_aliases WHERE trial_id = ? ORDER BY created_at",
        trialId,
      )
      .toArray()
      .map((row) => row.alias);
  }

  /** Newest first, each row already told apart from the paying customers. */
  private trialList(): TrialView[] {
    const now = Date.now();
    return this.ctx.storage.sql
      .exec<TrialRow>("SELECT * FROM trials ORDER BY started_at DESC LIMIT 2000")
      .toArray()
      .map((row) => {
        const aliases = this.trialAliasesOf(row.trial_id);
        const expiresAt = row.started_at + TRIAL_DAYS * DAY_MS;
        return {
          deviceId: row.trial_id,
          aliases,
          startedAt: row.started_at,
          lastSeenAt: row.last_seen_at,
          installs: row.installs,
          expiresAt,
          expired: expiresAt < now,
          converted: this.resolve([row.trial_id, ...aliases]) !== null,
        };
      });
  }

  /**
   * Every purchase ever settled, oldest first. This is the source the revenue
   * chart reads, which is why nothing here is ever pruned: the history has to
   * stay browsable months and years later.
   */
  private orderHistory(): OrderView[] {
    return this.ctx.storage.sql
      .exec<{
        order_id: string;
        device_id: string;
        plan: string;
        amount_cents: number;
        currency: string;
        email: string;
        created_at: number;
        accepted_at: number | null;
        recorded_at: number | null;
        ip: string | null;
        user_agent: string | null;
        lang: string | null;
        text: string | null;
      }>(
        `SELECT o.order_id, o.device_id, o.plan, o.amount_cents, o.currency, o.email, o.created_at,
                c.accepted_at, c.recorded_at, c.ip, c.user_agent, c.lang, c.text
         FROM orders o
         LEFT JOIN checkout_consents c ON c.session_id = o.order_id
         ORDER BY o.created_at`,
      )
      .toArray()
      .map((row) => ({
        orderId: row.order_id,
        deviceId: row.device_id,
        plan: row.plan,
        amountCents: row.amount_cents,
        currency: row.currency,
        email: row.email,
        createdAt: row.created_at,
        consent:
          row.accepted_at === null
            ? null
            : {
                acceptedAt: row.accepted_at,
                recordedAt: row.recorded_at ?? row.accepted_at,
                ip: row.ip ?? "",
                userAgent: row.user_agent ?? "",
                lang: row.lang ?? "",
                text: row.text ?? "",
              },
      }));
  }

  /** Read used by the Android app on every launch; also records the heartbeat. */
  private status(
    identifiers: string[],
    fresh = false,
  ): {
    found: boolean;
    status: "active" | "suspended" | "revoked" | "expired" | "none";
    plan: string;
    expiresAt: number | null;
    note: string;
    deviceId: string;
    serverTime: number;
    trialStartedAt: number | null;
    trialInstalls: number;
  } {
    const row = this.resolve(identifiers);
    const serverTime = Date.now();
    // Recorded for paid devices too: the anchor must still be there if the
    // licence later expires, so nobody falls back into a second free week.
    const trial = this.trial(identifiers, fresh);
    if (!row) {
      return {
        found: false,
        status: "none",
        plan: "",
        expiresAt: null,
        note: "",
        deviceId: unique(identifiers)[0] ?? "",
        serverTime,
        trialStartedAt: trial?.startedAt ?? null,
        trialInstalls: trial?.installs ?? 0,
      };
    }
    this.link(row.device_id, identifiers);
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET last_seen_at = ? WHERE device_id = ?",
      serverTime,
      row.device_id,
    );
    const view = toView(row);
    const status =
      view.status === "active" && view.expired ? "expired" : (view.status as "active" | "suspended" | "revoked");
    return {
      found: true,
      status,
      plan: view.plan,
      expiresAt: view.expiresAt,
      note: view.note,
      deviceId: row.device_id,
      serverTime,
      trialStartedAt: trial?.startedAt ?? null,
      trialInstalls: trial?.installs ?? 0,
    };
  }

  private orderKnown(orderId: string): boolean {
    if (!orderId) return false;
    return (
      this.ctx.storage.sql.exec("SELECT order_id FROM orders WHERE order_id = ?", orderId).toArray().length > 0
    );
  }

  /**
   * Creates or renews a licence. An annual purchase on top of a still-valid
   * annual licence stacks onto the remaining time instead of truncating it.
   */
  private issue(body: Record<string, unknown>): { ok: boolean; license: LicenseView } {
    const deviceId = String(body.deviceId ?? "");
    const planId = String(body.plan ?? "annual") as PlanId;
    const plan = PLANS[planId] ?? PLANS.annual;
    const now = Date.now();
    const existing = this.find(deviceId);
    const orderId = String(body.orderId ?? "");
    const email = String(body.email ?? "");
    const label = String(body.label ?? "");
    const source = String(body.source ?? "stripe");
    // Only set when a reseller sells it; otherwise the licence keeps its seller.
    const resellerId = String(body.resellerId ?? "");
    const amountCents = Number(body.amountCents ?? plan.priceCents);
    // Manual grants and gift codes carry their own duration; store purchases use the plan's.
    const custom = body.term === undefined ? null : readTermLoose(JSON.stringify(body.term));
    const term: Term = custom ?? (plan.durationDays === null ? { kind: "lifetime" } : { kind: "months", months: 12 });
    const base =
      existing?.expires_at && existing.expires_at > now && existing.status === "active"
        ? existing.expires_at
        : now;
    const expiresAt = custom ? expiryFor(term, base) : plan.durationDays === null ? null : base + plan.durationDays * DAY_MS;
    // The app reads "no expiry" as lifetime, so the plan follows the expiry.
    const storedPlan: PlanId = expiresAt === null ? "lifetime" : "annual";

    this.ctx.storage.sql.exec(
      `INSERT INTO licenses
         (device_id, status, plan, email, label, note, created_at, updated_at, expires_at, last_seen_at, order_id, amount_cents, source, term, reseller_id)
       VALUES (?, 'active', ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         reseller_id = CASE WHEN excluded.reseller_id <> '' THEN excluded.reseller_id ELSE licenses.reseller_id END,
         status = 'active',
         plan = excluded.plan,
         email = CASE WHEN excluded.email <> '' THEN excluded.email ELSE licenses.email END,
         label = CASE WHEN excluded.label <> '' THEN excluded.label ELSE licenses.label END,
         note = '',
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at,
         order_id = excluded.order_id,
         amount_cents = excluded.amount_cents,
         source = excluded.source,
         term = excluded.term`,
      deviceId,
      storedPlan,
      email,
      label,
      now,
      now,
      expiresAt,
      existing?.last_seen_at ?? null,
      orderId,
      amountCents,
      source,
      termCode(term),
      resellerId,
    );

    if (orderId) {
      this.ctx.storage.sql.exec(
        `INSERT INTO orders (order_id, device_id, plan, amount_cents, currency, email, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_id) DO NOTHING`,
        orderId,
        deviceId,
        planId,
        amountCents,
        plan.currency,
        email,
        now,
      );
    }

    // A licence granted for one name also covers the other names presented with it.
    this.link(deviceId, identifiersOf(body));

    const row = this.find(deviceId);
    return { ok: true, license: toView(row as LicenseRow, this.aliasesOf(deviceId)) };
  }

  // ---- Licence transfer ------------------------------------------------------

  private transferRetry(keys: string[], now: number): number {
    let retry = 0;
    for (const key of keys) {
      const entry = this.transferFailures.get(key);
      if (!entry) continue;
      if (now - entry.since > TRANSFER_WINDOW_MS) {
        this.transferFailures.delete(key);
        continue;
      }
      if (entry.count >= MAX_TRANSFER_FAILURES) {
        retry = Math.max(retry, Math.ceil((entry.since + TRANSFER_WINDOW_MS - now) / 1000));
      }
    }
    return retry;
  }

  private noteTransferFailure(keys: string[], now: number): void {
    for (const key of keys) {
      const entry = this.transferFailures.get(key);
      if (!entry || now - entry.since > TRANSFER_WINDOW_MS) {
        this.transferFailures.set(key, { count: 1, since: now });
      } else {
        entry.count += 1;
      }
    }
  }

  /**
   * Moves a licence to another device: same plan, same expiry, same email. The
   * old device loses it the next time its app checks in. Customers prove both
   * devices (old one by key or purchase email, new one by key); the dashboard
   * moves it directly.
   */
  private licenseTransfer(body: Record<string, unknown>): TransferOutcome {
    const now = Date.now();
    const method = String(body.method ?? "key");
    const admin = method === "admin";
    const fromId = String(body.fromId ?? "");
    const toId = String(body.toId ?? "");
    const guardKeys = [`ip:${String(body.ip ?? "")}`, `from:${fromId}`];

    if (!admin) {
      const retry = this.transferRetry(guardKeys, now);
      if (retry > 0) return { ok: false, error: "too many attempts", retryInSeconds: retry };
    }

    // Which licence, and the old device when it is proven by key.
    const fromDevice = this.deviceByIdentifier(fromId);
    const license = this.resolve(
      method === "key" && fromDevice ? [fromDevice.device_id, fromDevice.mac, fromId] : [fromId],
    );
    if (!license) {
      if (!admin) this.noteTransferFailure(guardKeys, now);
      return { ok: false, error: "licence not found" };
    }

    // The new device, by every name it answers to.
    const toDevice = this.deviceByIdentifier(toId);
    if (!admin && !toDevice) return { ok: false, error: "new device unknown" };
    const toPrimary = toDevice?.device_id ?? toId;
    const toNames = unique([toPrimary, toDevice?.mac ?? "", toId, String(body.toMac ?? "")]);

    if (toNames.includes(license.device_id) || this.resolve(toNames)?.device_id === license.device_id) {
      return { ok: false, error: "same device" };
    }
    if (license.status === "revoked") return { ok: false, error: "licence revoked" };
    const expired = license.expires_at !== null && license.expires_at < now;
    if (!admin && license.status === "suspended") return { ok: false, error: "licence suspended" };
    if (!admin && expired) return { ok: false, error: "licence expired" };

    // A trial on the new device never blocks (trials are not licences). A live
    // licence there blocks only when it is worth at least as much as the one
    // arriving: lifetime, or ending on the same day or later. A shorter one is
    // replaced, so the device simply keeps the later end date.
    const target = this.resolve(toNames);
    let replacedLive = false;
    if (target) {
      const targetLive = target.status === "active" && (target.expires_at === null || target.expires_at >= now);
      if (targetLive) {
        if (target.expires_at === null) return { ok: false, error: "new device has lifetime licence" };
        if (license.expires_at !== null && target.expires_at >= license.expires_at) {
          return { ok: false, error: "new device has longer licence" };
        }
        replacedLive = true;
      }
    }

    if (!admin) {
      const last = this.ctx.storage.sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM license_transfers WHERE to_id = ? AND method != 'admin' ORDER BY created_at DESC LIMIT 1",
          license.device_id,
        )
        .toArray()[0];
      if (last && now - last.created_at < TRANSFER_COOLDOWN_MS) {
        return {
          ok: false,
          error: "transfer too soon",
          retryInSeconds: Math.ceil((last.created_at + TRANSFER_COOLDOWN_MS - now) / 1000),
        };
      }

      // Proof that the licence is theirs.
      if (method === "email") {
        const typed = String(body.email ?? "").trim().toLowerCase();
        const known = new Set(
          [
            license.email,
            ...this.ctx.storage.sql
              .exec<{ email: string }>("SELECT email FROM orders WHERE device_id = ?", license.device_id)
              .toArray()
              .map((row) => row.email),
          ]
            .map((value) => value.trim().toLowerCase())
            .filter(Boolean),
        );
        if (!typed || !known.has(typed)) {
          this.noteTransferFailure(guardKeys, now);
          return { ok: false, error: "wrong email" };
        }
      } else {
        if (!fromDevice) {
          this.noteTransferFailure(guardKeys, now);
          return { ok: false, error: "wrong old key" };
        }
        const old = this.verifyKey(fromDevice, String(body.fromKey ?? ""), now);
        if (!old.ok) {
          this.noteTransferFailure(guardKeys, now);
          return old.retryInSeconds
            ? { ok: false, error: "too many attempts", retryInSeconds: old.retryInSeconds }
            : { ok: false, error: "wrong old key" };
        }
      }

      // Proof that they hold the new device.
      const fresh = this.verifyKey(toDevice as DeviceRow, String(body.toKey ?? ""), now);
      if (!fresh.ok) {
        return fresh.retryInSeconds
          ? { ok: false, error: "too many attempts", retryInSeconds: fresh.retryInSeconds }
          : { ok: false, error: "wrong new key" };
      }
    }

    // A dead licence already on the new device makes way for the live one.
    if (target) {
      this.ctx.storage.sql.exec("DELETE FROM licenses WHERE device_id = ?", target.device_id);
      this.ctx.storage.sql.exec("DELETE FROM device_aliases WHERE device_id = ?", target.device_id);
    }

    const stamp = new Date(now).toISOString().slice(0, 10);
    const replaced =
      replacedLive && target
        ? `sostituita licenza ${target.plan} in scadenza il ${new Date(target.expires_at ?? now).toISOString().slice(0, 10)}`
        : "";
    const note = [license.note, `Trasferita da ${license.device_id} il ${stamp}`, replaced]
      .filter(Boolean)
      .join(" · ")
      .slice(-500);
    this.ctx.storage.sql.exec(
      `INSERT INTO licenses
         (device_id, status, plan, email, label, note, created_at, updated_at, expires_at, last_seen_at,
          order_id, amount_cents, source, term, reseller_id, reseller_note)
       SELECT ?, status, plan, email, label, ?, created_at, ?, expires_at, NULL, order_id, amount_cents, source, term,
              reseller_id, reseller_note
       FROM licenses WHERE device_id = ?`,
      toPrimary,
      note,
      now,
      license.device_id,
    );
    this.ctx.storage.sql.exec("DELETE FROM licenses WHERE device_id = ?", license.device_id);
    this.ctx.storage.sql.exec("DELETE FROM device_aliases WHERE device_id = ?", license.device_id);
    for (const name of toNames) {
      this.ctx.storage.sql.exec("DELETE FROM device_aliases WHERE alias = ?", name);
    }
    this.link(toPrimary, toNames);
    // Orders follow the licence, so the revenue view and the email proof keep working.
    this.ctx.storage.sql.exec(
      "UPDATE orders SET device_id = ? WHERE device_id = ?",
      toPrimary,
      license.device_id,
    );
    // Code uses follow it too, so revoking or restoring them still reaches the licence.
    this.ctx.storage.sql.exec(
      "UPDATE promo_redemptions SET device_id = ? WHERE device_id = ?",
      toPrimary,
      license.device_id,
    );
    this.ctx.storage.sql.exec(
      "UPDATE reseller_charges SET device_id = ? WHERE device_id = ?",
      toPrimary,
      license.device_id,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO license_transfers (id, from_id, to_id, method, plan, email, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      `x_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      license.device_id,
      toPrimary,
      method,
      license.plan,
      license.email,
      String(body.ip ?? "").slice(0, 64),
      now,
    );
    this.transferFailures.delete(`from:${fromId}`);

    return {
      ok: true,
      fromId: license.device_id,
      toId: toPrimary,
      plan: license.plan,
      expiresAt: license.expires_at,
      email: license.email,
      method,
    };
  }

  private transferList(): TransferView[] {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        from_id: string;
        to_id: string;
        method: string;
        plan: string;
        email: string;
        created_at: number;
      }>("SELECT * FROM license_transfers ORDER BY created_at DESC LIMIT 200")
      .toArray()
      .map((row) => ({
        id: row.id,
        fromId: row.from_id,
        toId: row.to_id,
        method: row.method,
        plan: row.plan,
        email: row.email,
        createdAt: row.created_at,
      }));
  }

  private setStatus(deviceId: string, status: StoredStatus, note: string): { ok: boolean } {
    if (status !== "active" && status !== "suspended" && status !== "revoked") return { ok: false };
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET status = ?, note = ?, updated_at = ? WHERE device_id = ?",
      status,
      note,
      Date.now(),
      deviceId,
    );
    return { ok: true };
  }

  private extend(deviceId: string, days: number): { ok: boolean; expiresAt: number | null } {
    const row = this.find(deviceId);
    if (!row || !Number.isFinite(days)) return { ok: false, expiresAt: null };
    if (row.expires_at === null) return { ok: true, expiresAt: null };
    const base = row.expires_at > Date.now() ? row.expires_at : Date.now();
    const expiresAt = base + days * 24 * 60 * 60 * 1000;
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET expires_at = ?, updated_at = ? WHERE device_id = ?",
      expiresAt,
      Date.now(),
      deviceId,
    );
    return { ok: true, expiresAt };
  }

  /**
   * Changes how long an existing licence lasts. Months and days are added to
   * what is left (or start today if it already ran out); a date is set as is.
   */
  private setTerm(deviceId: string, term: Term | null): { ok: boolean; error?: string; expiresAt?: number | null } {
    const row = this.find(deviceId);
    if (!row) return { ok: false, error: "licence not found" };
    if (!term) return { ok: false, error: "invalid duration" };
    const now = Date.now();
    const base = row.expires_at !== null && row.expires_at > now ? row.expires_at : now;
    const expiresAt = expiryFor(term, base);
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET expires_at = ?, plan = ?, term = ?, updated_at = ? WHERE device_id = ?",
      expiresAt,
      expiresAt === null ? "lifetime" : "annual",
      termCode(term),
      now,
      deviceId,
    );
    return { ok: true, expiresAt };
  }

  // ---- Promo codes ------------------------------------------------------

  private promoRow(code: string): PromoRow | null {
    if (!code) return null;
    return (
      this.ctx.storage.sql.exec<PromoRow>("SELECT * FROM promo_codes WHERE code = ?", code).toArray()[0] ?? null
    );
  }

  /** Same as promoQuote, but an address that keeps guessing gets locked out for a while. */
  private promoQuoteGuarded(ip: string, code: string, planId: string): PromoQuote {
    const now = Date.now();
    const key = ip || "unknown";
    const entry = this.promoFailures.get(key);
    if (entry && now - entry.since > PROMO_WINDOW_MS) this.promoFailures.delete(key);
    const current = this.promoFailures.get(key);
    if (current && current.count >= MAX_PROMO_FAILURES) return { ok: false, error: "too many attempts" };
    const quote = this.promoQuote(code, planId);
    if (!quote.ok && quote.error === "code not found") {
      this.promoFailures.set(key, { count: (current?.count ?? 0) + 1, since: current?.since ?? now });
      if (this.promoFailures.size > 5000) this.promoFailures.clear();
    }
    return quote;
  }

  /** What a code is worth on a plan right now, with every reason it might not apply. */
  private promoQuote(code: string, planId: string): PromoQuote {
    const row = this.promoRow(code);
    if (!row) return { ok: false, error: "code not found" };
    if (row.active !== 1) return { ok: false, error: "code disabled" };
    if (row.expires_at !== null && row.expires_at < Date.now()) return { ok: false, error: "code expired" };
    if (row.max_uses > 0 && row.used_count >= row.max_uses) return { ok: false, error: "code used up" };

    const view = promoView(row);
    if (view.kind === "gift") {
      const term = view.term ?? { kind: "months", months: 12 };
      return {
        ok: true,
        code: row.code,
        kind: "gift",
        plan: term.kind === "lifetime" ? "lifetime" : "annual",
        listCents: 0,
        discountCents: 0,
        finalCents: 0,
        term,
      };
    }

    const plan = PLANS[planId as PlanId];
    if (!plan) return { ok: false, error: "unknown plan" };
    if (view.appliesTo !== "all" && view.appliesTo !== plan.id) return { ok: false, error: "code not valid for this plan" };
    const raw =
      view.kind === "percent"
        ? Math.round((plan.priceCents * Math.min(100, Math.max(0, view.value))) / 100)
        : Math.max(0, view.value);
    let finalCents = Math.max(0, plan.priceCents - raw);
    if (finalCents > 0 && finalCents < MIN_CHARGE_CENTS) finalCents = MIN_CHARGE_CENTS;
    return {
      ok: true,
      code: row.code,
      kind: view.kind,
      plan: plan.id,
      listCents: plan.priceCents,
      discountCents: plan.priceCents - finalCents,
      finalCents,
      term: null,
    };
  }

  /**
   * Turns a gift code (or a 100% discount) into a licence without any payment.
   * Runs inside the Durable Object, so two people cannot spend the last use at once.
   */
  private promoRedeemFree(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    deviceId?: string;
    plan?: string;
    expiresAt?: number | null;
    term?: string;
  } {
    const code = normalizeCode(String(body.code ?? ""));
    const quote = this.promoQuoteGuarded(String(body.ip ?? ""), code, String(body.plan ?? ""));
    if (!quote.ok) return { ok: false, error: quote.error };
    if (quote.finalCents > 0) return { ok: false, error: "code needs payment" };

    const identifiers = identifiersOf(body);
    const existing = this.resolve(identifiers);
    const deviceId = existing?.device_id ?? identifiers[0] ?? "";
    if (!deviceId) return { ok: false, error: "invalid device id" };

    const term: Term = quote.term ?? (quote.plan === "lifetime" ? { kind: "lifetime" } : { kind: "months", months: 12 });
    // A timed gift must never shorten a lifetime licence already owned.
    if (existing && existing.status === "active" && existing.expires_at === null && term.kind !== "lifetime") {
      return { ok: false, error: "already lifetime" };
    }
    const reused = this.ctx.storage.sql
      .exec(
        "SELECT id FROM promo_redemptions WHERE code = ? AND device_id = ? AND status = 'active'",
        code,
        deviceId,
      )
      .toArray();
    if (reused.length > 0) return { ok: false, error: "already redeemed" };
    const owner = this.promoRow(code)?.reseller_id ?? "";

    const issued = this.issue({
      resellerId: owner,
      deviceId,
      identifiers,
      plan: quote.plan,
      term,
      email: String(body.email ?? "").trim().slice(0, 160),
      orderId: "",
      amountCents: 0,
      source: "gift",
    });
    this.recordRedemption(code, deviceId, "", quote.plan, quote.listCents, 0, String(body.email ?? ""));
    return {
      ok: true,
      deviceId,
      plan: issued.license.plan,
      expiresAt: issued.license.expiresAt,
      term: issued.license.term,
    };
  }

  /** Called once Stripe confirms a discounted payment; safe to call twice for one order. */
  private promoRecordPaid(body: Record<string, unknown>): { ok: boolean } {
    const orderId = String(body.orderId ?? "");
    const code = normalizeCode(String(body.code ?? ""));
    if (!orderId || !code) return { ok: false };
    const seen = this.ctx.storage.sql
      .exec("SELECT id FROM promo_redemptions WHERE order_id = ?", orderId)
      .toArray();
    if (seen.length > 0) return { ok: true };
    this.recordRedemption(
      code,
      String(body.deviceId ?? ""),
      orderId,
      String(body.plan ?? ""),
      Number(body.discountCents ?? 0),
      Number(body.paidCents ?? 0),
      String(body.email ?? ""),
    );
    return { ok: true };
  }

  private recordRedemption(
    code: string,
    deviceId: string,
    orderId: string,
    plan: string,
    discountCents: number,
    paidCents: number,
    email: string,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO promo_redemptions
         (id, code, device_id, order_id, plan, discount_cents, paid_cents, email, created_at, status, reseller_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      crypto.randomUUID(),
      code,
      deviceId,
      orderId,
      plan,
      Math.max(0, Math.round(discountCents)),
      Math.max(0, Math.round(paidCents)),
      email.slice(0, 160),
      Date.now(),
      this.promoRow(code)?.reseller_id ?? "",
    );
    this.ctx.storage.sql.exec("UPDATE promo_codes SET used_count = used_count + 1 WHERE code = ?", code);
  }

  private promoList(): PromoView[] {
    return this.ctx.storage.sql
      .exec<PromoRow>("SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 2000")
      .toArray()
      .map(promoView);
  }

  private redemptionList(): RedemptionView[] {
    return this.ctx.storage.sql
      .exec<RedemptionRow>("SELECT * FROM promo_redemptions ORDER BY created_at DESC LIMIT 2000")
      .toArray()
      .map(redemptionView);
  }

  /**
   * Creates one custom code (e.g. NATALE20) or a batch of random single codes
   * (e.g. 20 gift cards to hand out). Returns the codes actually created.
   */
  private promoCreate(body: Record<string, unknown>): { ok: boolean; error?: string; codes?: string[] } {
    const kind = String(body.kind ?? "");
    if (kind !== "percent" && kind !== "amount" && kind !== "gift") return { ok: false, error: "invalid kind" };
    const value = Math.round(Number(body.value ?? 0));
    if (kind === "percent" && !(value >= 1 && value <= 100)) return { ok: false, error: "percent must be 1-100" };
    if (kind === "amount" && !(value >= 1 && value <= 100_000)) return { ok: false, error: "invalid amount" };
    const term = kind === "gift" ? readTerm(body.term) : null;
    if (kind === "gift" && (!term || term.kind === "date")) return { ok: false, error: "invalid duration" };
    const appliesTo = String(body.appliesTo ?? "all");
    const applies = appliesTo === "annual" || appliesTo === "lifetime" ? appliesTo : "all";
    const maxUses = Math.max(0, Math.min(100_000, Math.round(Number(body.maxUses ?? 1)) || 0));
    const expiresRaw = Number(body.expiresAt ?? 0);
    const expiresAt = Number.isFinite(expiresRaw) && expiresRaw > Date.now() ? expiresRaw : null;
    const note = String(body.note ?? "").trim().slice(0, 120);
    const count = Math.max(1, Math.min(200, Math.round(Number(body.count ?? 1)) || 1));
    const custom = normalizeCode(String(body.code ?? ""));
    const resellerId = String(body.resellerId ?? "");
    if (resellerId && !this.resellerRow(resellerId)) return { ok: false, error: "reseller not found" };

    if (custom) {
      if (!/^[A-Z0-9-]{3,32}$/.test(custom)) return { ok: false, error: "code must be 3-32 letters, digits or dashes" };
      if (this.promoRow(custom)) return { ok: false, error: "code already exists" };
    }
    const codes: string[] = [];
    const batch = count > 1 ? crypto.randomUUID().slice(0, 8) : "";
    const now = Date.now();
    for (let i = 0; i < (custom ? 1 : count); i += 1) {
      let code = custom;
      if (!code) {
        do code = randomCode();
        while (this.promoRow(code));
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO promo_codes (code, kind, value, applies_to, term, max_uses, used_count, expires_at, active, note, batch, created_at, reseller_id)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?)`,
        code,
        kind,
        kind === "gift" ? 0 : value,
        kind === "gift" ? "all" : applies,
        term ? JSON.stringify(term) : "",
        maxUses,
        expiresAt,
        note,
        batch,
        now + i,
        resellerId,
      );
      codes.push(code);
    }
    return { ok: true, codes };
  }

  private updateDetails(deviceId: string, label: string, email: string): { ok: boolean } {
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET label = ?, email = ?, updated_at = ? WHERE device_id = ?",
      label,
      email,
      Date.now(),
      deviceId,
    );
    return { ok: true };
  }

  private list(withDevices = false): LicenseView[] {
    const info = withDevices ? this.deviceInfoIndex() : null;
    return this.ctx.storage.sql
      .exec<LicenseRow>("SELECT * FROM licenses ORDER BY updated_at DESC LIMIT 2000")
      .toArray()
      .map((row) => {
        const aliases = this.aliasesOf(row.device_id);
        const view = toView(row, aliases);
        if (info) {
          for (const name of [row.device_id, ...aliases]) {
            const found = info.get(name);
            if (found && (!view.device || found.updatedAt > view.device.updatedAt)) view.device = found;
          }
        }
        return view;
      });
  }

  private stats(): {
    total: number;
    active: number;
    suspended: number;
    revoked: number;
    expired: number;
    lifetime: number;
    subscription: number;
    trialsActive: number;
    trialsExpired: number;
    reinstalls: number;
    revenueCents: number;
    revenueCents30d: number;
  } {
    const licenses = this.list();
    const live = licenses.filter((l) => l.status === "active" && !l.expired);
    const trials = this.trialList().filter((t) => !t.converted);
    const orders = this.ctx.storage.sql
      .exec<{ amount_cents: number; created_at: number }>("SELECT amount_cents, created_at FROM orders")
      .toArray();
    const monthAgo = Date.now() - 30 * DAY_MS;
    return {
      total: licenses.length,
      active: live.length,
      suspended: licenses.filter((l) => l.status === "suspended").length,
      revoked: licenses.filter((l) => l.status === "revoked").length,
      expired: licenses.filter((l) => l.status === "active" && l.expired).length,
      lifetime: live.filter((l) => l.plan === "lifetime").length,
      subscription: live.filter((l) => l.plan !== "lifetime").length,
      trialsActive: trials.filter((t) => !t.expired).length,
      trialsExpired: trials.filter((t) => t.expired).length,
      // Every extra install beyond the first, across all devices: a rough
      // measure of how often the free window is being probed.
      reinstalls: trials.reduce((sum, t) => sum + Math.max(0, t.installs - 1), 0),
      revenueCents: orders.reduce((sum, o) => sum + o.amount_cents, 0),
      revenueCents30d: orders
        .filter((o) => o.created_at >= monthAgo)
        .reduce((sum, o) => sum + o.amount_cents, 0),
    };
  }

  // ---- Code uses: revoke, restore, email -------------------------------------

  private redemptionRow(id: string): RedemptionRow | null {
    if (!id) return null;
    return (
      this.ctx.storage.sql.exec<RedemptionRow>("SELECT * FROM promo_redemptions WHERE id = ?", id).toArray()[0] ??
      null
    );
  }

  /**
   * Switches off the licence one code use gave and hands the use back to the
   * code. With a reseller id, only that reseller's uses can be touched.
   */
  private redemptionRevoke(id: string, resellerId: string): { ok: boolean; error?: string; deviceId?: string; code?: string } {
    const row = this.redemptionRow(id);
    if (!row) return { ok: false, error: "use not found" };
    if (resellerId && row.reseller_id !== resellerId) return { ok: false, error: "use not found" };
    if (row.status === "revoked") return { ok: true, deviceId: row.device_id, code: row.code };
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE promo_redemptions SET status = 'revoked', revoked_at = ? WHERE id = ?",
      now,
      id,
    );
    this.ctx.storage.sql.exec(
      "UPDATE promo_codes SET used_count = MAX(0, used_count - 1) WHERE code = ?",
      row.code,
    );
    const license = this.resolve([row.device_id]);
    if (license) this.setStatus(license.device_id, "revoked", `Codice ${row.code} annullato`);
    return { ok: true, deviceId: license?.device_id ?? row.device_id, code: row.code };
  }

  /** Takes the use again and switches the licence back on, if the code still has a use left. */
  private redemptionRestore(id: string, resellerId: string): { ok: boolean; error?: string; deviceId?: string; code?: string } {
    const row = this.redemptionRow(id);
    if (!row) return { ok: false, error: "use not found" };
    if (resellerId && row.reseller_id !== resellerId) return { ok: false, error: "use not found" };
    if (row.status !== "revoked") return { ok: true, deviceId: row.device_id, code: row.code };
    const code = this.promoRow(row.code);
    if (code && code.max_uses > 0 && code.used_count >= code.max_uses) return { ok: false, error: "code used up" };
    this.ctx.storage.sql.exec("UPDATE promo_redemptions SET status = 'active', revoked_at = NULL WHERE id = ?", id);
    this.ctx.storage.sql.exec("UPDATE promo_codes SET used_count = used_count + 1 WHERE code = ?", row.code);
    const license = this.resolve([row.device_id]);
    if (license) this.setStatus(license.device_id, "active", "");
    return { ok: true, deviceId: license?.device_id ?? row.device_id, code: row.code };
  }

  /** Corrects the email of a code use and of the licence it opened. */
  private redemptionEmail(id: string, email: string): { ok: boolean; error?: string; deviceId?: string; previous?: string } {
    const row = this.redemptionRow(id);
    if (!row) return { ok: false, error: "use not found" };
    const clean = email.trim().slice(0, 160);
    this.ctx.storage.sql.exec("UPDATE promo_redemptions SET email = ? WHERE id = ?", clean, id);
    const license = this.resolve([row.device_id]);
    if (license) {
      this.ctx.storage.sql.exec(
        "UPDATE licenses SET email = ?, updated_at = ? WHERE device_id = ?",
        clean,
        Date.now(),
        license.device_id,
      );
    }
    return { ok: true, deviceId: license?.device_id ?? row.device_id, previous: row.email };
  }

  /** Changes how many times a code can be used (never below what is already used) or its reseller. */
  private promoUpdate(body: Record<string, unknown>): { ok: boolean; error?: string; before?: Record<string, unknown> } {
    const code = normalizeCode(String(body.code ?? ""));
    const row = this.promoRow(code);
    if (!row) return { ok: false, error: "code not found" };
    const before = { maxUses: row.max_uses, resellerId: row.reseller_id, note: row.note };
    if (body.maxUses !== undefined) {
      const maxUses = Math.round(Number(body.maxUses));
      if (!Number.isFinite(maxUses) || maxUses < 0 || maxUses > 100_000) return { ok: false, error: "invalid uses" };
      if (maxUses > 0 && maxUses < row.used_count) return { ok: false, error: "uses below used" };
      this.ctx.storage.sql.exec("UPDATE promo_codes SET max_uses = ? WHERE code = ?", maxUses, code);
    }
    if (body.resellerId !== undefined) {
      const resellerId = String(body.resellerId ?? "");
      if (resellerId && !this.resellerRow(resellerId)) return { ok: false, error: "reseller not found" };
      this.ctx.storage.sql.exec("UPDATE promo_codes SET reseller_id = ? WHERE code = ?", resellerId, code);
    }
    if (body.note !== undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE promo_codes SET note = ? WHERE code = ?",
        String(body.note ?? "").trim().slice(0, 120),
        code,
      );
    }
    return { ok: true, before };
  }

  // ---- Audit log -------------------------------------------------------------

  private audit(body: Record<string, unknown>): void {
    const actorType = String(body.actorType ?? "system");
    let details = "{}";
    try {
      details = JSON.stringify(body.details ?? {}).slice(0, 4000);
    } catch {
      /* keep empty */
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO audit_log (created_at, actor_type, actor_id, actor_name, action, target, details, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      Date.now(),
      actorType === "admin" || actorType === "reseller" ? actorType : "system",
      String(body.actorId ?? "").slice(0, 64),
      String(body.actorName ?? "").slice(0, 64),
      String(body.action ?? "").slice(0, 64),
      String(body.target ?? "").slice(0, 200),
      details,
      String(body.ip ?? "").slice(0, 64),
    );
    // Trimmed now and then, so the log cannot grow without bound.
    if (Math.random() < 0.01) {
      this.ctx.storage.sql.exec(
        "DELETE FROM audit_log WHERE id <= (SELECT MAX(id) FROM audit_log) - ?",
        MAX_AUDIT_KEPT,
      );
    }
  }

  private logs(body: Record<string, unknown>): AuditEntry[] {
    const actorType = String(body.actorType ?? "");
    const actorId = String(body.actorId ?? "");
    const limit = Math.max(1, Math.min(2000, Math.round(Number(body.limit ?? 500)) || 500));
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (actorType === "admin" || actorType === "reseller" || actorType === "system") {
      where.push("actor_type = ?");
      args.push(actorType);
    }
    if (actorId) {
      where.push("actor_id = ?");
      args.push(actorId);
    }
    const sql = `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return this.ctx.storage.sql
      .exec<{
        id: number;
        created_at: number;
        actor_type: string;
        actor_id: string;
        actor_name: string;
        action: string;
        target: string;
        details: string;
        ip: string;
      }>(sql, ...args, limit)
      .toArray()
      .map((row) => {
        let details: Record<string, unknown> = {};
        try {
          details = JSON.parse(row.details) as Record<string, unknown>;
        } catch {
          /* keep empty */
        }
        return {
          id: row.id,
          createdAt: row.created_at,
          actorType: row.actor_type as AuditEntry["actorType"],
          actorId: row.actor_id,
          actorName: row.actor_name,
          action: row.action,
          target: row.target,
          details,
          ip: row.ip,
        };
      });
  }

  // ---- Device details ------------------------------------------------------

  private saveDeviceInfo(body: Record<string, unknown>): void {
    const deviceId = String(body.deviceId ?? "").slice(0, 64);
    if (!deviceId) return;
    const info = (body.info ?? {}) as Record<string, unknown>;
    const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);
    const rawKind = text(info.kind, 16).toLowerCase();
    const kind = rawKind === "tv" || rawKind === "phone" || rawKind === "tablet" ? rawKind : "";
    const userAgent = text(body.userAgent, 300);
    const existing = this.ctx.storage.sql
      .exec<DeviceInfoRow>("SELECT * FROM device_info WHERE device_id = ?", deviceId)
      .toArray()[0];
    const row = {
      mac: text(body.mac, 64) || existing?.mac || "",
      kind: kind || existing?.kind || "",
      manufacturer: text(info.manufacturer, 60) || existing?.manufacturer || "",
      model: text(info.model, 80) || existing?.model || "",
      os: text(info.os, 60) || existing?.os || "",
      appVersion: text(info.appVersion, 30) || existing?.app_version || "",
      userAgent: userAgent || existing?.user_agent || "",
    };
    // Nothing new: skip the write, the app checks in often.
    if (
      existing &&
      existing.mac === row.mac &&
      existing.kind === row.kind &&
      existing.manufacturer === row.manufacturer &&
      existing.model === row.model &&
      existing.os === row.os &&
      existing.app_version === row.appVersion &&
      existing.user_agent === row.userAgent &&
      Date.now() - existing.updated_at < DAY_MS
    ) {
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO device_info (device_id, mac, kind, manufacturer, model, os, app_version, user_agent, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         mac = excluded.mac, kind = excluded.kind, manufacturer = excluded.manufacturer, model = excluded.model,
         os = excluded.os, app_version = excluded.app_version, user_agent = excluded.user_agent,
         updated_at = excluded.updated_at`,
      deviceId,
      row.mac,
      row.kind,
      row.manufacturer,
      row.model,
      row.os,
      row.appVersion,
      row.userAgent,
      Date.now(),
    );
  }

  /** Every known device by each of its names (id and MAC). */
  private deviceInfoIndex(): Map<string, DeviceInfoView> {
    const index = new Map<string, DeviceInfoView>();
    for (const row of this.ctx.storage.sql.exec<DeviceInfoRow>("SELECT * FROM device_info").toArray()) {
      const view: DeviceInfoView = {
        kind: row.kind,
        manufacturer: row.manufacturer,
        model: row.model,
        os: row.os,
        appVersion: row.app_version,
        userAgent: row.user_agent,
        updatedAt: row.updated_at,
      };
      for (const name of [row.device_id, row.mac]) {
        if (!name) continue;
        const current = index.get(name);
        if (!current || current.updatedAt < view.updatedAt) index.set(name, view);
      }
    }
    return index;
  }

  // ---- Resellers -----------------------------------------------------------

  private resellerRow(id: string): ResellerRow | null {
    if (!id) return null;
    return this.ctx.storage.sql.exec<ResellerRow>("SELECT * FROM resellers WHERE id = ?", id).toArray()[0] ?? null;
  }

  /** Everything the Worker needs to check a login or a session; never sent to a browser. */
  private resellerAuth(body: Record<string, unknown>): ResellerRow | null {
    if (body.id) return this.resellerRow(String(body.id));
    const username = String(body.username ?? "").trim().toLowerCase();
    if (!username) return null;
    return (
      this.ctx.storage.sql.exec<ResellerRow>("SELECT * FROM resellers WHERE username = ?", username).toArray()[0] ??
      null
    );
  }

  /** Second-factor bookkeeping: a pending secret while setting up, the last step used, the login time. */
  private resellerTwofa(body: Record<string, unknown>): { ok: boolean } {
    const id = String(body.id ?? "");
    const op = String(body.op ?? "");
    const now = Date.now();
    if (op === "pending") {
      this.ctx.storage.sql.exec(
        "UPDATE resellers SET twofa_pending = ?, updated_at = ? WHERE id = ?",
        String(body.secret ?? ""),
        now,
        id,
      );
    } else if (op === "activate") {
      this.ctx.storage.sql.exec(
        `UPDATE resellers SET twofa_secret = twofa_pending, twofa_pending = '', twofa_last_step = ?,
           last_login_at = ?, updated_at = ? WHERE id = ? AND twofa_pending <> ''`,
        Number(body.step ?? 0),
        now,
        now,
        id,
      );
    } else if (op === "login") {
      this.ctx.storage.sql.exec(
        "UPDATE resellers SET twofa_last_step = ?, last_login_at = ? WHERE id = ?",
        Number(body.step ?? 0),
        now,
        id,
      );
    } else {
      return { ok: false };
    }
    return { ok: true };
  }

  private resellerView(row: ResellerRow): ResellerView {
    const count = (sql: string, ...args: (string | number)[]) =>
      Number(this.ctx.storage.sql.exec<{ n: number }>(sql, ...args).toArray()[0]?.n ?? 0);
    const now = Date.now();
    return {
      id: row.id,
      username: row.username,
      credits: row.credits,
      creditsAdded: row.credits_added,
      creditsSpent: row.credits_spent,
      twofaEnabled: Boolean(row.twofa_secret),
      disabled: row.disabled === 1,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
      stats: {
        licenses: count("SELECT COUNT(*) AS n FROM licenses WHERE reseller_id = ?", row.id),
        liveLicenses: count(
          "SELECT COUNT(*) AS n FROM licenses WHERE reseller_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at >= ?)",
          row.id,
          now,
        ),
        codes: count("SELECT COUNT(*) AS n FROM promo_codes WHERE reseller_id = ?", row.id),
        codesUsed: count("SELECT COALESCE(SUM(used_count), 0) AS n FROM promo_codes WHERE reseller_id = ?", row.id),
        redemptions: count("SELECT COUNT(*) AS n FROM promo_redemptions WHERE reseller_id = ?", row.id),
        revokedRedemptions: count(
          "SELECT COUNT(*) AS n FROM promo_redemptions WHERE reseller_id = ? AND status = 'revoked'",
          row.id,
        ),
        revokes: count(
          "SELECT COUNT(*) AS n FROM audit_log WHERE actor_type = 'reseller' AND actor_id = ? AND action LIKE '%revoke%' AND action NOT LIKE '%refused'",
          row.id,
        ),
        restores: count(
          "SELECT COUNT(*) AS n FROM audit_log WHERE actor_type = 'reseller' AND actor_id = ? AND action LIKE '%restore%' AND action NOT LIKE '%refused'",
          row.id,
        ),
      },
    };
  }

  private resellerList(): ResellerView[] {
    return this.ctx.storage.sql
      .exec<ResellerRow>("SELECT * FROM resellers ORDER BY created_at DESC")
      .toArray()
      .map((row) => this.resellerView(row));
  }

  private resellerCreate(body: Record<string, unknown>): { ok: boolean; error?: string; id?: string } {
    const username = String(body.username ?? "").trim().toLowerCase();
    if (!USERNAME_RE.test(username)) return { ok: false, error: "invalid username" };
    if (this.resellerAuth({ username })) return { ok: false, error: "username taken" };
    const hash = String(body.hash ?? "");
    const salt = String(body.salt ?? "");
    if (!hash || !salt) return { ok: false, error: "invalid password" };
    const credits = Math.max(0, Math.min(100_000, Math.round(Number(body.credits ?? 0)) || 0));
    const id = `rs_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO resellers (id, username, pass_hash, pass_salt, pass_version, credits, credits_added, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      id,
      username,
      hash,
      salt,
      credits,
      credits,
      now,
      now,
    );
    return { ok: true, id };
  }

  /** New name and/or password; either one ends every open session of that reseller. */
  private resellerUpdate(body: Record<string, unknown>): { ok: boolean; error?: string; before?: string } {
    const row = this.resellerRow(String(body.id ?? ""));
    if (!row) return { ok: false, error: "reseller not found" };
    const now = Date.now();
    if (body.username !== undefined && String(body.username).trim()) {
      const username = String(body.username).trim().toLowerCase();
      if (!USERNAME_RE.test(username)) return { ok: false, error: "invalid username" };
      const taken = this.resellerAuth({ username });
      if (taken && taken.id !== row.id) return { ok: false, error: "username taken" };
      this.ctx.storage.sql.exec(
        "UPDATE resellers SET username = ?, pass_version = pass_version + 1, updated_at = ? WHERE id = ?",
        username,
        now,
        row.id,
      );
    }
    if (body.hash && body.salt) {
      this.ctx.storage.sql.exec(
        "UPDATE resellers SET pass_hash = ?, pass_salt = ?, pass_version = pass_version + 1, updated_at = ? WHERE id = ?",
        String(body.hash),
        String(body.salt),
        now,
        row.id,
      );
    }
    return { ok: true, before: row.username };
  }

  private resellerResetTwofa(id: string): { ok: boolean; error?: string; username?: string } {
    const row = this.resellerRow(id);
    if (!row) return { ok: false, error: "reseller not found" };
    this.ctx.storage.sql.exec(
      `UPDATE resellers SET twofa_secret = '', twofa_pending = '', twofa_last_step = 0,
         pass_version = pass_version + 1, updated_at = ? WHERE id = ?`,
      Date.now(),
      id,
    );
    return { ok: true, username: row.username };
  }

  private resellerDisable(id: string, disabled: boolean): { ok: boolean; error?: string; username?: string } {
    const row = this.resellerRow(id);
    if (!row) return { ok: false, error: "reseller not found" };
    this.ctx.storage.sql.exec(
      "UPDATE resellers SET disabled = ?, updated_at = ? WHERE id = ?",
      disabled ? 1 : 0,
      Date.now(),
      id,
    );
    return { ok: true, username: row.username };
  }

  /** Deletes the account; its customers and codes stay, back under the owner. */
  private resellerDelete(id: string): { ok: boolean; error?: string; username?: string; licenses?: number } {
    const row = this.resellerRow(id);
    if (!row) return { ok: false, error: "reseller not found" };
    const licenses = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM licenses WHERE reseller_id = ?", id)
      .toArray()[0]?.n ?? 0;
    this.ctx.storage.sql.exec("DELETE FROM resellers WHERE id = ?", id);
    this.ctx.storage.sql.exec("UPDATE licenses SET reseller_id = '' WHERE reseller_id = ?", id);
    this.ctx.storage.sql.exec("UPDATE promo_codes SET reseller_id = '' WHERE reseller_id = ?", id);
    return { ok: true, username: row.username, licenses: Number(licenses) };
  }

  /** Adds (or with a negative delta removes) credits; the balance never goes below zero. */
  private resellerCredits(id: string, delta: number): { ok: boolean; error?: string; credits?: number; username?: string } {
    const row = this.resellerRow(id);
    if (!row) return { ok: false, error: "reseller not found" };
    const step = Math.round(delta);
    if (!Number.isFinite(step) || step === 0 || Math.abs(step) > 100_000) return { ok: false, error: "invalid credits" };
    const credits = Math.max(0, row.credits + step);
    const applied = credits - row.credits;
    this.ctx.storage.sql.exec(
      "UPDATE resellers SET credits = ?, credits_added = credits_added + ?, updated_at = ? WHERE id = ?",
      credits,
      applied,
      Date.now(),
      id,
    );
    return { ok: true, credits, username: row.username };
  }

  /** Ties licences, found by MAC or id, to a reseller ('' gives them back to the owner). */
  private assignReseller(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    assigned?: string[];
    notFound?: string[];
  } {
    const resellerId = String(body.resellerId ?? "");
    if (resellerId && !this.resellerRow(resellerId)) return { ok: false, error: "reseller not found" };
    const identifiers = Array.isArray(body.identifiers) ? unique(body.identifiers.map(String)).slice(0, 500) : [];
    const assigned: string[] = [];
    const notFound: string[] = [];
    for (const id of identifiers) {
      const license = this.resolve([id]);
      if (!license) {
        notFound.push(id);
        continue;
      }
      this.ctx.storage.sql.exec(
        "UPDATE licenses SET reseller_id = ?, updated_at = ? WHERE device_id = ?",
        resellerId,
        Date.now(),
        license.device_id,
      );
      if (!assigned.includes(license.device_id)) assigned.push(license.device_id);
    }
    return { ok: true, assigned, notFound };
  }

  /** What one reseller sees in their panel: only their own customers, codes and uses. */
  private resellerData(resellerId: string) {
    const row = this.resellerRow(resellerId);
    if (!row) return { ok: false, error: "reseller not found" };
    this.backfillResellerCharges();
    const licenses = this.ctx.storage.sql
      .exec<LicenseRow>("SELECT * FROM licenses WHERE reseller_id = ? ORDER BY updated_at DESC LIMIT 2000", resellerId)
      .toArray()
      .map((license) => ({
        ...toView(license, this.aliasesOf(license.device_id)),
        refund: this.resellerRefundOf(resellerId, license.device_id),
      }));
    const codes = this.ctx.storage.sql
      .exec<PromoRow>("SELECT * FROM promo_codes WHERE reseller_id = ? ORDER BY created_at DESC LIMIT 2000", resellerId)
      .toArray()
      .map(promoView);
    const redemptions = this.ctx.storage.sql
      .exec<RedemptionRow>(
        "SELECT * FROM promo_redemptions WHERE reseller_id = ? ORDER BY created_at DESC LIMIT 2000",
        resellerId,
      )
      .toArray()
      .map(redemptionView);
    return {
      ok: true,
      me: { id: row.id, username: row.username, credits: row.credits, creditsSpent: row.credits_spent },
      licenses,
      codes,
      redemptions,
    };
  }

  /** Fills the charges of the last refund window from the log, once, for activations made before it was kept. */
  private backfillResellerCharges(): void {
    if (this.setting("reseller_charges_backfilled") === "1") return;
    this.putSetting("reseller_charges_backfilled", "1");
    const since = Date.now() - RESELLER_REFUND_WINDOW_MS;
    const rows = this.ctx.storage.sql
      .exec<{ id: number; actor_id: string; details: string; created_at: number }>(
        "SELECT id, actor_id, details, created_at FROM audit_log WHERE action = 'activate' AND actor_type = 'reseller' AND created_at >= ?",
        since,
      )
      .toArray();
    for (const row of rows) {
      try {
        const details = JSON.parse(row.details) as { cost?: unknown; license?: { deviceId?: unknown } };
        const deviceId = String(details.license?.deviceId ?? "");
        const credits = Math.round(Number(details.cost ?? 0));
        if (!deviceId || !(credits > 0)) continue;
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO reseller_charges (id, reseller_id, device_id, credits, created_at) VALUES (?, ?, ?, ?, ?)",
          `audit_${row.id}`,
          row.actor_id,
          this.resolve([deviceId])?.device_id ?? deviceId,
          credits,
          row.created_at,
        );
      } catch {
        /* unreadable entry */
      }
    }
  }

  /** Credits one gift code was paid with: one per year of the licence it gives. */
  private codeCredits(code: string): number {
    const term = readTermLoose(this.promoRow(code)?.term ?? "");
    if (term && term.kind === "months") return Math.max(1, Math.round(term.months / 12));
    return 1;
  }

  /** What cancelling this licence now would give back to the reseller. */
  private resellerRefundOf(resellerId: string, deviceId: string, now = Date.now()): ResellerRefund {
    const since = now - RESELLER_REFUND_WINDOW_MS;
    const charges = this.ctx.storage.sql
      .exec<{ credits: number; created_at: number }>(
        "SELECT credits, created_at FROM reseller_charges WHERE reseller_id = ? AND device_id = ? AND refunded_at IS NULL AND created_at >= ?",
        resellerId,
        deviceId,
        since,
      )
      .toArray();
    const uses = this.ctx.storage.sql
      .exec<{ code: string; created_at: number }>(
        "SELECT code, created_at FROM promo_redemptions WHERE reseller_id = ? AND device_id = ? AND status = 'active' AND order_id = '' AND created_at >= ?",
        resellerId,
        deviceId,
        since,
      )
      .toArray();
    let credits = 0;
    let first: number | null = null;
    for (const charge of charges) {
      credits += charge.credits;
      first = first === null ? charge.created_at : Math.min(first, charge.created_at);
    }
    for (const use of uses) {
      credits += this.codeCredits(use.code);
      first = first === null ? use.created_at : Math.min(first, use.created_at);
    }
    return { credits, until: first === null ? null : first + RESELLER_REFUND_WINDOW_MS };
  }

  /**
   * A reseller cancels one of their licences: it is deleted, and the credits
   * it cost come back in full when it was activated in the last 15 days.
   */
  private resellerLicenseCancel(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    deviceId?: string;
    refunded?: number;
    credits?: number;
  } {
    const resellerId = String(body.resellerId ?? "");
    const reseller = this.resellerRow(resellerId);
    if (!reseller || reseller.disabled === 1) return { ok: false, error: "reseller not found" };
    const license = this.find(String(body.deviceId ?? ""));
    if (!license || license.reseller_id !== resellerId || !resellerId) return { ok: false, error: "licence not found" };
    if (license.status === "suspended") return { ok: false, error: "blocked by owner" };
    this.backfillResellerCharges();
    const now = Date.now();
    const refund = this.resellerRefundOf(resellerId, license.device_id, now);
    const since = now - RESELLER_REFUND_WINDOW_MS;

    this.ctx.storage.sql.exec(
      "UPDATE reseller_charges SET refunded_at = ? WHERE reseller_id = ? AND device_id = ? AND refunded_at IS NULL AND created_at >= ?",
      now,
      resellerId,
      license.device_id,
      since,
    );
    // Older charges are spent for good: mark them so they never count again.
    this.ctx.storage.sql.exec(
      "UPDATE reseller_charges SET refunded_at = 0 WHERE reseller_id = ? AND device_id = ? AND refunded_at IS NULL",
      resellerId,
      license.device_id,
    );
    this.ctx.storage.sql.exec(
      "UPDATE promo_redemptions SET status = 'revoked', revoked_at = ? WHERE device_id = ? AND reseller_id = ? AND status = 'active'",
      now,
      license.device_id,
      resellerId,
    );
    this.ctx.storage.sql.exec("DELETE FROM licenses WHERE device_id = ?", license.device_id);
    this.ctx.storage.sql.exec(
      "DELETE FROM device_aliases WHERE device_id = ? OR alias = ?",
      license.device_id,
      license.device_id,
    );
    if (refund.credits > 0) {
      this.ctx.storage.sql.exec(
        "UPDATE resellers SET credits = credits + ?, credits_spent = MAX(0, credits_spent - ?), updated_at = ? WHERE id = ?",
        refund.credits,
        refund.credits,
        now,
        resellerId,
      );
    }
    return {
      ok: true,
      deviceId: license.device_id,
      refunded: refund.credits,
      credits: reseller.credits + refund.credits,
    };
  }

  private spendCredits(resellerId: string, amount: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE resellers SET credits = credits - ?, credits_spent = credits_spent + ?, updated_at = ? WHERE id = ?",
      amount,
      amount,
      Date.now(),
      resellerId,
    );
  }

  /**
   * Recognises a device from either name it shows in the app (ID or MAC) and
   * says which app it runs, so a reseller can type just one of them.
   */
  private deviceLookup(identifier: string): {
    ok: boolean;
    found: boolean;
    deviceId: string;
    mac: string;
    platform: "ios" | "android" | "";
    model: string;
  } {
    const none = { ok: true, found: false, deviceId: "", mac: "", platform: "" as const, model: "" };
    if (!identifier) return none;
    const device = this.deviceByIdentifier(identifier);
    const info =
      this.ctx.storage.sql
        .exec<DeviceInfoRow>(
          "SELECT * FROM device_info WHERE device_id = ? OR mac = ? ORDER BY updated_at DESC LIMIT 1",
          device?.device_id ?? identifier,
          identifier,
        )
        .toArray()[0] ?? null;
    const license = this.resolve([identifier]);
    const deviceId = device?.device_id ?? info?.device_id ?? license?.device_id ?? "";
    if (!deviceId) return none;
    const mac = device?.mac || info?.mac || "";
    const os = (info?.os ?? "").toLowerCase();
    const agent = (info?.user_agent ?? "").toLowerCase();
    const platform: "ios" | "android" | "" =
      os.startsWith("ios") || os.startsWith("ipados") || agent.includes("cfnetwork") || agent.includes("darwin")
        ? "ios"
        : os.startsWith("android") || agent.includes("okhttp") || agent.includes("ktor") || agent.includes("dalvik")
          ? "android"
          : "";
    const model = [info?.manufacturer, info?.model].filter(Boolean).join(" ");
    return { ok: true, found: true, deviceId, mac, platform, model };
  }

  /** A reseller activates a device directly: one credit per year. */
  private resellerActivate(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    license?: LicenseView;
    credits?: number;
    cost?: number;
  } {
    const resellerId = String(body.resellerId ?? "");
    const row = this.resellerRow(resellerId);
    if (!row || row.disabled === 1) return { ok: false, error: "reseller not found" };
    const years = Math.round(Number(body.years ?? 1));
    if (!(years >= 1 && years <= 5)) return { ok: false, error: "invalid years" };
    const cost = years;
    if (row.credits < cost) return { ok: false, error: "not enough credits" };
    const typed = identifiersOf(body);
    if (typed.length === 0) return { ok: false, error: "invalid device id" };
    // One name is enough: the device's other name is added when the app has been seen.
    const known = this.deviceLookup(typed[0]);
    const identifiers = known.found ? unique([known.deviceId, known.mac, ...typed]) : typed;
    const existing = this.resolve(identifiers);
    const now = Date.now();
    if (existing) {
      const mine = existing.reseller_id === resellerId;
      const live = existing.status === "active" && (existing.expires_at === null || existing.expires_at >= now);
      if (existing.status === "active" && existing.expires_at === null) return { ok: false, error: "already lifetime" };
      if (!mine && live) return { ok: false, error: "device has licence" };
      if (!mine && existing.status !== "active") return { ok: false, error: "device blocked" };
    }
    const deviceId = existing?.device_id ?? identifiers[0];
    const issued = this.issue({
      deviceId,
      identifiers,
      plan: "annual",
      term: { kind: "months", months: 12 * years },
      email: String(body.email ?? "").trim().slice(0, 160),
      orderId: "",
      amountCents: 0,
      source: "reseller",
      resellerId,
    });
    const note = String(body.note ?? "").trim().slice(0, 500);
    if (note) {
      this.ctx.storage.sql.exec("UPDATE licenses SET reseller_note = ? WHERE device_id = ?", note, deviceId);
    }
    this.spendCredits(resellerId, cost);
    this.ctx.storage.sql.exec(
      "INSERT INTO reseller_charges (id, reseller_id, device_id, credits, created_at) VALUES (?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      resellerId,
      deviceId,
      cost,
      now,
    );
    return { ok: true, license: issued.license, credits: row.credits - cost, cost };
  }

  /** Single-use gift codes worth N years, paid with credits up front. */
  private resellerCodeCreate(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    codes?: string[];
    credits?: number;
    cost?: number;
  } {
    const resellerId = String(body.resellerId ?? "");
    const row = this.resellerRow(resellerId);
    if (!row || row.disabled === 1) return { ok: false, error: "reseller not found" };
    const years = Math.round(Number(body.years ?? 1));
    const count = Math.round(Number(body.count ?? 1));
    if (!(years >= 1 && years <= 5)) return { ok: false, error: "invalid years" };
    if (!(count >= 1 && count <= 50)) return { ok: false, error: "invalid count" };
    const cost = years * count;
    if (row.credits < cost) return { ok: false, error: "not enough credits" };
    const created = this.promoCreate({
      kind: "gift",
      term: { kind: "months", months: 12 * years },
      maxUses: 1,
      count,
      note: String(body.note ?? ""),
      resellerId,
    });
    if (!created.ok) return { ok: false, error: created.error };
    this.spendCredits(resellerId, cost);
    return { ok: true, codes: created.codes, credits: row.credits - cost, cost };
  }

  private resellerNote(body: Record<string, unknown>): { ok: boolean; error?: string } {
    const resellerId = String(body.resellerId ?? "");
    const license = this.find(String(body.deviceId ?? ""));
    if (!license || license.reseller_id !== resellerId || !resellerId) return { ok: false, error: "licence not found" };
    this.ctx.storage.sql.exec(
      "UPDATE licenses SET reseller_note = ? WHERE device_id = ?",
      String(body.note ?? "").trim().slice(0, 500),
      license.device_id,
    );
    return { ok: true };
  }

  /**
   * A reseller switches one of their licences off, or back on. They can only
   * switch back on what they (or a code use they revoked) switched off: a
   * block set by the owner stays.
   */
  private resellerLicenseStatus(body: Record<string, unknown>): { ok: boolean; error?: string } {
    const resellerId = String(body.resellerId ?? "");
    const license = this.find(String(body.deviceId ?? ""));
    if (!license || license.reseller_id !== resellerId || !resellerId) return { ok: false, error: "licence not found" };
    const status = String(body.status ?? "");
    if (status === "revoked") {
      if (license.status === "suspended") return { ok: false, error: "blocked by owner" };
      this.setStatus(license.device_id, "revoked", RESELLER_REVOKE_NOTE);
      return { ok: true };
    }
    if (status === "active") {
      if (license.status === "active") return { ok: true };
      // A licence switched off through a code use comes back through that use.
      const theirs = license.status === "revoked" && license.note === RESELLER_REVOKE_NOTE;
      if (!theirs) return { ok: false, error: "blocked by owner" };
      this.setStatus(license.device_id, "active", "");
      return { ok: true };
    }
    return { ok: false, error: "invalid status" };
  }
}
