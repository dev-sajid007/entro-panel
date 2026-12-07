# M05 Model configuration and provider credentials

This completes M05. The admin can give an instance API keys for approved LLM providers and choose its default model. Keys are write-only: EntroPanel never shows them again, never stores them in plaintext, and keeps them out of OpenClaw's config file. Everything was verified locally on 2026-12-07 against the pinned OpenClaw 2026.10.34 image. No real provider was called, and no VPS deployment was tested.

## Approved providers

Only these providers can be configured. Admins can't enter base URLs, so instances can't be pointed at arbitrary endpoints (SPEC §11, SSRF).

| Provider | OpenClaw id | Key variable | How 2026.10.34 supports it |
|---|---|---|---|
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` | Bundled plugin |
| OpenAI | `openai` | `OPENAI_API_KEY` | Bundled plugin |
| Google Gemini | `google` | `GEMINI_API_KEY` | Bundled plugin |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | Bundled plugin |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | No plugin in this release. The adapter defines a fixed OpenAI-compatible provider at `https://api.deepseek.com/v1`, with models `deepseek-chat` and `deepseek-reasoner` |

Models are written as `provider/model`, for example `anthropic/claude-sonnet-4-6`. A model is accepted only from a provider that has a key. DeepSeek accepts only its two defined models.

## How a key travels

1. **Dashboard.** The admin types the key into a password field. The browser sends it once, over the session-protected API, and clears it when the server accepts it.
2. **API.** The API encrypts the key with AES-256-GCM, using `ENTRO_CREDENTIAL_KEY` and a random nonce. The staging row, instance and provider are bound in as associated data, so a ciphertext can't be moved to another row, instance or provider. The ciphertext goes into `credential_staging` with a 24-hour expiry.
   - The database also gets metadata in `instance_secrets`: provider, version, whether it is applied, and `secret_ref`, which says where the key lives in the cluster.
   - The idempotency hash uses an HMAC of the key, never a plain hash.
3. **Worker.** The worker decrypts the key and writes it to the instance's `provider-credentials` Secret with a JSON merge patch. Other keys in the Secret are left untouched, and removing a key sets it to null.
4. **Cleanup.**
   - When the operation succeeds or is cancelled, the ciphertext is erased.
   - When it fails, the ciphertext is kept so the operation can be retried, until it expires.
   - Expired ciphertexts are erased at the next configuration request.
   - Purging an instance erases all of its staged keys.
5. **Gateway.** The Gateway reads the key from the Secret as an environment variable (`envFrom`, optional). OpenClaw finds it by its usual variable name, and DeepSeek's config uses an env SecretRef. The key is never written into `openclaw.json`; OpenClaw's own `secrets audit --check` reports `plaintext=0`.

The API returns only "key set, version N, applied or not, last changed". It never returns the key, a prefix or a fingerprint. Audit entries list which providers' keys changed, never the values.

## How a change is applied

Each change creates a config revision (`instance_configs`) and a `CONFIGURE` operation. Only one operation can run per instance. Its stages:

1. **scale-down, wait-stopped:** stop the Gateway, so only one writer ever touches the state volume.
2. **credentials:** merge the keys into the Secret.
3. **config:** run a one-off Job against the volumes. It is as hardened as the init Job and has no Secret access. It runs the adapter's commands in order:
   - for DeepSeek, `config set --replace models.providers.deepseek <fixed definition>`
   - `models set <provider/model>`
   - `config set agents.defaults.modelPolicy.allow ["<provider>/*", …]`
   - `config validate`
4. **gateway, health:** start the Gateway again if it should be running, and pass the authenticated health check. A stopped instance stays stopped and uses the new settings at its next start.

On a running instance this means a short restart, which the dashboard's button says ("Apply and restart"). OpenClaw can hot-reload model settings, but environment-variable keys need a restart anyway, and stopping first avoids two writers on the volume.

**Settings EntroPanel manages:**
- `agents.defaults.model.primary`
- `agents.defaults.modelPolicy.allow`
- `models.providers.deepseek`

All other settings are left as they are; the test checks that the Gateway settings written by init survive.

**Concurrency:** every change carries `expectedRevision`. If someone else changed the config since the page loaded, the request gets `409 CONFIG_CONFLICT`.

### Findings on the pinned image

These are what the adapter relies on. They were checked offline in a throwaway container with fake keys.

- **Model names:** `config set agents.defaults.model.primary` refuses any model that isn't in the catalog, and the catalog is empty until the Gateway runs with a real key. `models set` saves the model with a warning, so the adapter uses it. A mistyped model name is therefore accepted, and fails only when an agent uses it.
- **Removal:** `config unset` fails when the key is absent, so it can't be retried safely. EntroPanel never unsets. When the DeepSeek key is removed, its provider definition stays in the config but drops out of the allowlist.
- **Redaction:** `config get` masks every `apiKey` field, including a SecretRef's variable name, so inspection shows only that the key is an env reference.
- **No model set:** OpenClaw falls back to an OpenAI model, which is why a default model is required as soon as any key is set.

## API

All routes are under `/api/v1` and need a session and a CSRF token. Changes also need an `Idempotency-Key` and return `202` with `{ instanceId, operationId, replayed }`.

| Method | Path | Body |
|---|---|---|
| GET | `/instances/:id/config` | Returns the revision, status, default model, and every approved provider with key metadata |
| PATCH | `/instances/:id/config` | `{ expectedRevision, primaryModel?, credentials?: { <provider>: <key> }, removeCredentials?: [<provider>] }` |
| PUT | `/instances/:id/secrets/:provider` | `{ value, expectedRevision }`: set or rotate one key |
| DELETE | `/instances/:id/secrets/:provider` | `{ expectedRevision }`: remove one key |

Errors:
- `400 INVALID_REQUEST`: an unknown provider or field, a malformed key, a model from a provider without a key, or removing the key of the default model's provider.
- `404` for other organizations' instances.
- `409 CONFIG_CONFLICT`, `OPERATION_IN_PROGRESS`, `INVALID_STATE` (nothing changed, not initialized, or deleted).
- `503 CREDENTIALS_UNAVAILABLE` when the server has no `ENTRO_CREDENTIAL_KEY`.

## Configuration

| Variable | Purpose |
|---|---|
| `ENTRO_CREDENTIAL_KEY` | Base64 of 32 random bytes (`openssl rand -base64 32`). The API and worker need the same value. Without it, the API refuses keys with 503 and the worker fails configure operations with `CREDENTIAL_KEY_MISSING`. |
| `ENTRO_CREDENTIAL_KEY_VERSION` | Label for the key, stored with each ciphertext (default `1`). A ciphertext made under another version fails with `CREDENTIAL_KEY_MISMATCH` and must be re-entered. |

The key only protects keys in transit through the database, for at most 24 hours. Losing it loses nothing stored: keys already in the cluster are unaffected.

## Database

Migration `0005_config_credentials.sql` adds:
- `instance_configs`: revisions of the managed config, with status `PENDING`, `APPLIED`, `FAILED` or `SUPERSEDED`
- `instance_secrets`: metadata only, as SPEC §7 requires
- `credential_staging`: ciphertext only, at most 2 KiB, erased after use

It also allows the `CONFIGURE` operation type.

## Tests

| Command | Covers |
|---|---|
| `pnpm test` | **Encryption:** round trip, fresh nonces, no plaintext in the ciphertext, and refusal after moving to another row, instance or provider, tampering, or the wrong key; key loading; keyed fingerprints; key shape. **Adapter commands:** DeepSeek SecretRef, `models set`, the allowlist, validation last, no key in any command. **Config Job:** command order, hardening, no Secret access. **Engine:** configure on running and stopped instances, a rejected config, resume after a crash. **API, 5 tests:** write-only acceptance, with the key absent from every table and response; idempotent replay; one operation at a time; revision conflicts; decryption by the worker store and refusal of expired, foreign-key or missing-key payloads; retry after failure re-using the staged key; validation of models, providers and keys; rotation and removal; audit without values; 503 without a credential key; organization scoping. |
| `pnpm test:e2e` | **1 new browser test:** adding a key in a password field, choosing a model, the "Applying" state, the field clearing, the applied state, refusal of a model without a key, and the key absent from the page, API responses and browser storage after a reload. |
| `pnpm test:m05:config` | **The real flow on K3s** with a worker and fake keys: configure two providers on a running instance (Secret contents, Gateway restarted and ready, ciphertext erased); read `openclaw.json` back from the volume (model, allowlist, DeepSeek provider with an env reference, Gateway settings intact, `secrets audit` clean); configure a stopped instance without starting it; rotate one key and remove another (the Secret holds exactly the current keys); no key in worker or Job logs. Passed 6 of 6 on 2026-12-07 in about 10 minutes. |

## Known limitations

- **No live provider check.** EntroPanel doesn't call the provider to test a key or model. A wrong key or mistyped model shows up only when an agent runs. A `models status --probe` check could be added once outbound calls from the worker are acceptable.
- **Restart on change.** Every change restarts a running Gateway.
- **The last key can't be removed.** The default model's provider must keep its key, and there is no "clear configuration" action yet. Replace the key or delete the instance instead.
- **Fixed provider list.** Adding a provider, or a DeepSeek model, means an adapter change. Custom base URLs, OAuth sign-in and fallback models are not supported.
- **Secret encryption at rest** in the cluster is K3s's job: enable `--secrets-encryption` on the production server (SPEC §11). The local development cluster does not enable it.
