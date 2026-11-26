# Duka-Yangu endpoint matrix (plan steps 4, 7–8)

Status: demo reads are served by the `shops.is_demo` flag (set by the
seeder and the migration); pre-v2 `NULL`-shop data is unreachable until
`scripts/migrate_v2.py --apply` moves it to the unclaimed shop.
Registration consumes a single-use invite code atomically (one code, one
shop; used/expired/revoked/unknown all return the same generic 403),
with a per-IP limit on failed guesses and `audit_log` entries for
invite created/used/revoked/failed (raw codes never stored or logged).

Every endpoint, its auth rule, and how its shop is resolved. The shop id
always comes from the logged-in session; no endpoint accepts a
client-supplied shop id in any form. Enforced by
[backend/tests/test_isolation.py](../backend/tests/test_isolation.py)
(`test_route_inventory_guard`).

| Method | Path | Auth rule | Shop resolution | Origin check |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/register` | public (single-use invite code, `DUKA_INVITE_CODE` fallback) | creates a new shop (`is_demo = 0`; demo name rejected with 422; code marked used in the same transaction) | yes |
| POST | `/api/auth/login` | public (rate limited) | session created for the user's shop | yes |
| POST | `/api/auth/logout` | login required | revokes the session's shop session | yes |
| GET | `/api/auth/me` | login required | session shop | no (safe method) |
| POST | `/api/entry` | login required | session shop; draft saved under it | yes |
| POST | `/api/transactions/confirm` | login required | row must belong to session shop, else 404 | yes |
| POST | `/api/transcribe` | login required | charged to session shop quota | yes |
| GET | `/api/ledger` | login required | session shop only (NULL-shop rows unreachable) | no (safe method) |
| GET | `/api/credit/summary` | demo-read | session shop; `?view=demo` forces demo; anonymous gets demo | no (safe method) |
| GET | `/api/dashboard/weekly` | demo-read | session shop; `?view=demo` forces demo; anonymous gets demo | no (safe method) |
| GET | `/api/credit/explain` | demo-read | session shop; `?view=demo` forces demo; anonymous gets demo | no (safe method) |
| POST | `/api/passports` | login required | snapshot built from session shop only | yes |
| GET | `/api/passports` | login required | lists session shop only | no (safe method) |
| POST | `/api/passports/{id}/revoke` | login required | id must belong to session shop, else 404 | yes |
| GET | `/api/passports/{id}/activity` | login required | id must belong to session shop, else 404 | no (safe method) |
| GET | `/api/p/{token}` | public | shop taken from the passport row itself | no (safe method) |
| GET | `/api/health` | public | none (liveness probe) | no |
| GET | `/{path:path}` | public | none (static frontend bundle / SPA fallback) | no |

Notes:

- Cross-shop access (transaction, draft, or passport ids belonging to
  another shop) returns 404, indistinguishable from a missing id.
- Anonymous demo reads serve the shop with `shops.is_demo = 1`; without
  that row they return 404. Anonymous visitors can never write anything.
- State-changing requests (all POSTs) verify the `Origin` header matches
  our own origin or the `DUKA_ALLOWED_ORIGINS` list.
- Origin enforcement is ONE central check: `OriginCheckMiddleware`
  in `backend/app.py` runs for every state-changing method (POST, PUT,
  PATCH, DELETE) under `/api`, before routing, session auth, guards, AI
  quota charges, AI calls and database writes. There is no
  development-mode exemption (`DUKA_ENV` is never consulted); the only
  allowances are our own origin, the explicit `DUKA_ALLOWED_ORIGINS`
  list, and a same-site `Referer` when `Origin` is absent. A missing
  `Origin` with no same-site `Referer` (or a foreign/`null` `Origin`)
  is 403 before any side effect, so a rejected probe moves no AI
  counter. Handlers and the auth service still call the same
  `_check_origin` function for direct in-process callers.
  `backend/tests/test_isolation.py`
  (`test_origin_gate_covers_every_state_changing_route`) fails if the
  middleware is removed or any state-changing `/api` route (including
  register, login and logout) falls outside the gate.
  `backend/scripts/smoke_http.ps1` section 9 asserts the 403s and the
  unchanged counters over live HTTP through Invoke-WebRequest (on a
  clean cookie-only session), `HttpClient` and `curl.exe`. Every POST
  below also has missing-Origin, foreign-Origin, `null`-Origin and
  correct-Origin coverage over the real ASGI app in
  `backend/tests/test_origin_asgi.py`, asserting the 403s and that
  rejected requests move no usage counter or row.
- `audit_log` rows written by scoped endpoints carry the session
  `shop_id`; the public lender-view audit row keeps `shop_id` NULL.
- Explain and transcribe calls consume both the global daily cap
  (`DUKA_DAILY_AI_CAP`, default 400) and the per-shop quota
  (`DUKA_SHOP_AI_CAP`, default 60); when either is spent, explanations
  fall back to the template exactly as before.
