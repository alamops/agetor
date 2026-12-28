/** The database (migrations/). It sees push references and nonces, never a token or a send key. */
import type { Limits } from "./config.ts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import type { SealedRegistration, Vault } from "./vault.ts";

export type StoredRegistration = Pick<SealedRegistration, "keyVersion" | "sealed">;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const day = (now: number) => Math.floor(now / DAY_MS);

/** Registrations encrypted anew in one run of the schedule. */
const REENCRYPT_AT_ONCE = 200;

export class Store {
  constructor(private readonly db: D1Database) {}

  private async changed(sql: string, ...values: unknown[]): Promise<boolean> {
    const { meta } = await this.db.prepare(sql).bind(...values).run();
    return meta.changes > 0;
  }

  async isReady(): Promise<boolean> {
    return await this.db.prepare("SELECT 1 FROM registrations, nonces LIMIT 1").all().then(() => true, () => false);
  }

  /** Deletes a token's registrations over the limit, those unused for longest first and never `keep`. */
  private trim(keep: string, allTokenTags: string[], limits: Limits): D1PreparedStatement {
    return this.db
      .prepare(
        `DELETE FROM registrations WHERE rowid IN (
           SELECT rowid FROM registrations WHERE token_tag IN (SELECT value FROM json_each(?))
           ORDER BY push_ref = ? DESC, used_on DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      )
      .bind(JSON.stringify(allTokenTags), keep, limits.registrationsPerToken);
  }

  async add(pushRef: string, r: SealedRegistration, allTokenTags: string[], limits: Limits, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("INSERT INTO registrations (push_ref, token_tag, key_version, sealed, used_on) VALUES (?, ?, ?, ?, ?)")
        .bind(pushRef, r.tokenTag, r.keyVersion, r.sealed, day(now)),
      this.trim(pushRef, allTokenTags, limits),
    ]);
  }

  get(pushRef: string): Promise<StoredRegistration | null> {
    return this.db.prepare("SELECT key_version AS keyVersion, sealed FROM registrations WHERE push_ref = ?").bind(pushRef).first<StoredRegistration>();
  }

  /** False when the registration is no longer what was read (`was`). */
  async replace(pushRef: string, was: StoredRegistration, r: SealedRegistration, allTokenTags: string[], limits: Limits, now: number): Promise<boolean> {
    const [updated] = await this.db.batch([
      this.db
        .prepare("UPDATE registrations SET token_tag = ?, key_version = ?, sealed = ?, used_on = ? WHERE push_ref = ? AND sealed = ?")
        .bind(r.tokenTag, r.keyVersion, r.sealed, day(now), pushRef, was.sealed),
      this.trim(pushRef, allTokenTags, limits),
    ]);
    return updated!.meta.changes > 0;
  }

  async remove(pushRef: string): Promise<void> {
    await this.changed("DELETE FROM registrations WHERE push_ref = ?", pushRef);
  }

  /** False, and nothing deleted, when the phone has replaced its token since `was` was read. */
  removeUnchanged(pushRef: string, was: StoredRegistration): Promise<boolean> {
    return this.changed("DELETE FROM registrations WHERE push_ref = ? AND sealed = ?", pushRef, was.sealed);
  }

  /** False when the nonce was used before. */
  useNonce(pushRef: string, nonce: string, expiresAt: number): Promise<boolean> {
    return this.changed("INSERT INTO nonces (push_ref, nonce, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", pushRef, nonce, expiresAt);
  }

  /** False, and nothing counted, when the registration is at one of its limits. */
  countPush(pushRef: string, limits: Limits, now: number): Promise<boolean> {
    const minute = Math.floor(now / MINUTE_MS);
    // The hour is worked out here: D1 binds every number as a floating-point one, and `?1 / 60` would not be a whole hour.
    return this.changed(
      `UPDATE registrations SET
         minute_count = CASE WHEN minute = ?1 THEN minute_count + 1 ELSE 1 END,
         hour_count = CASE WHEN minute / 60 = ?6 THEN hour_count + 1 ELSE 1 END,
         minute = ?1,
         used_on = ?2
       WHERE push_ref = ?3
         AND NOT (minute = ?1 AND minute_count >= ?4)
         AND NOT (minute / 60 = ?6 AND hour_count >= ?5)`,
      minute, day(now), pushRef, limits.pushesPerMinute, limits.pushesPerHour, Math.floor(minute / 60),
    );
  }

  async deleteOld(limits: Limits, now: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM nonces WHERE expires_at <= ?").bind(now),
      this.db.prepare("DELETE FROM registrations WHERE used_on < ?").bind(day(now) - limits.unusedDays),
    ]);
  }

  /** Moves some registrations to the newest key. Once none is left on an older one, that secret can be deleted. */
  async reencrypt(vault: Vault): Promise<void> {
    const { results } = await this.db
      .prepare("SELECT push_ref AS pushRef, key_version AS keyVersion, sealed FROM registrations WHERE key_version < ? LIMIT ?")
      .bind(vault.currentVersion, REENCRYPT_AT_ONCE)
      .all<StoredRegistration & { pushRef: string }>();
    if (results.length === 0) return;
    const updates = results.map(async ({ pushRef, ...was }) => {
      const r = await vault.seal(pushRef, await vault.unseal(pushRef, was));
      return this.db
        .prepare("UPDATE registrations SET token_tag = ?, key_version = ?, sealed = ? WHERE push_ref = ? AND sealed = ?")
        .bind(r.tokenTag, r.keyVersion, r.sealed, pushRef, was.sealed);
    });
    await this.db.batch(await Promise.all(updates));
  }
}
