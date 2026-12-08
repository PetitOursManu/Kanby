# Kanby — API Documentation

Kanby exposes a complete JSON API for mobile clients (Android/iOS), external
scripts, and integrations. All functionality available in the web app is
accessible via the API.

## Base URL

```
https://your-kanby-domain.com
```

In development: `http://localhost:3000` (or your `APP_PORT`).

## Authentication

### Two methods

| Method | Header | Used by |
|--------|--------|---------|
| **API token** | `Authorization: Bearer kbt_...` | Mobile apps, scripts, Dashy widget |
| **Session cookie** | `kanby_session` (httpOnly) | Web app (browser) |

Both methods give access to the same endpoints. Bearer token takes
precedence if both are present.

### Mobile auth flow

```
1. Login      POST /api/auth/token  { email, password }  → { token: "kbt_...", user }
2. Use API    GET /api/boards       Authorization: Bearer kbt_...
3. Logout     POST /api/auth/revoke Authorization: Bearer kbt_...
```

The token is a `kbt_`-prefixed string. It is stored as a SHA-256 hash in the
database — the raw token is only shown once at creation. Tokens can be revoked
at any time from the web Profile page or via `POST /api/auth/revoke`.

### mustChangePwd

If the admin created the account with a temporary password, the login response
includes `mustChangePwd: true`. The mobile client must call
`POST /api/me/password` to set a new password before using the app.

## Conventions

- **Content-Type**: `application/json` for all requests with a body.
- **Errors**: `{ "error": "message in French" }` with appropriate HTTP status.
- **Dates**: ISO 8601 strings (e.g. `2026-06-27T12:00:00.000Z`).
- **IDs**: CUID strings (e.g. `ck1234abcd...`).

### HTTP status codes

| Code | Meaning |
|------|---------|
| 200 | Success |
| 201 | Created |
| 400 | Bad request (missing/invalid fields) |
| 401 | Not authenticated (invalid/missing token or cookie) |
| 403 | Forbidden (not enough permissions) |
| 404 | Resource not found |
| 409 | Conflict (duplicate email) |

---

## Health Check

### GET /api/health

Public health check — no auth required. Checks the app **and** the database
(used by the Docker/Coolify health check).

**Response 200**:
```json
{ "status": "ok", "service": "kanby", "database": "ok" }
```

**Response 503** (database unreachable):
```json
{ "status": "error", "service": "kanby", "database": "unreachable" }
```

```bash
curl https://kanby.example.com/api/health
```

---

## Auth

### POST /api/auth/register

Create a new account. Returns **403** when the instance runs with
`ALLOW_REGISTRATION=false` (only admins create accounts then). Display name:
80 characters max.

**Auth**: none

```json
{ "email": "alice@example.com", "password": "mypassword", "displayName": "Alice" }
```

**Response 200**:
```json
{ "user": { "id": "ck...", "email": "alice@example.com", "displayName": "Alice", "globalRole": "USER" } }
```

### POST /api/auth/login

Login via session cookie (web app). Sets `kanby_session` httpOnly cookie.

**Auth**: none

```json
{ "email": "alice@example.com", "password": "mypassword" }
```

**Response 200**:
```json
{ "user": { "id": "ck...", "email": "alice@example.com", "displayName": "Alice", "globalRole": "USER", "mustChangePwd": false } }
```

### POST /api/auth/token

Login via API token (mobile / external clients). Does NOT set a cookie.

**Auth**: none

```json
{ "email": "alice@example.com", "password": "mypassword", "label": "Pixel 8" }
```

**Response 200**:
```json
{
  "token": "kbt_a1b2c3d4e5f6...",
  "user": { "id": "ck...", "email": "alice@example.com", "displayName": "Alice", "globalRole": "USER", "mustChangePwd": false }
}
```

**Response 401**: `{ "error": "Identifiants invalides" }`

**Response 403**: `{ "error": "L'accès à l'API est désactivé pour votre compte" }` — an administrator
turned API access off for this user (restriction set from Kosmy Board; never for administrators).
Existing tokens of such a user are refused too (401).

```bash
curl -X POST https://kanby.example.com/api/auth/token \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com","password":"mypassword","label":"Pixel 8"}'
```

### POST /api/auth/logout

Clear the session cookie (web app logout).

**Auth**: none (clears cookie)

**Response 200**: `{ "ok": true }`

### POST /api/auth/revoke

Revoke the API token used to authenticate this request (mobile logout).

**Auth**: Bearer token

**Response 200**: `{ "ok": true }`

```bash
curl -X POST https://kanby.example.com/api/auth/revoke \
  -H "Authorization: Bearer kbt_..."
```

---

## Profile

### GET /api/me/profile

Get the current user's profile.

**Auth**: token or session

**Response 200**:
```json
{
  "id": "ck...",
  "email": "alice@example.com",
  "displayName": "Alice",
  "avatarUrl": null,
  "globalRole": "USER",
  "mustChangePwd": false
}
```

### PATCH /api/me/profile

Update display name or avatar.

**Auth**: token or session

```json
{ "displayName": "Alice Martin", "avatarUrl": "https://example.com/avatar.png" }
```

**Response 200**: updated profile (same shape as GET).

### POST /api/me/password

Change password.

**Auth**: token or session

```json
{ "currentPassword": "oldpass", "newPassword": "newpass123" }
```

**Response 200**: `{ "ok": true }`

### GET /api/me/tokens

List non-revoked API tokens.

**Auth**: token or session

**Response 200**:
```json
{
  "tokens": [
    { "id": "ck...", "label": "Dashy", "prefix": "kbt_a1b2", "lastUsedAt": "2026-06-27T...", "createdAt": "2026-06-20T..." }
  ]
}
```

### POST /api/me/tokens

Generate a new API token.

**Auth**: token or session

```json
{ "label": "My mobile app" }
```

**Response 201**:
```json
{ "raw": "kbt_a1b2c3d4...", "token": { "id": "ck...", "label": "My mobile app", "prefix": "kbt_a1b2", "createdAt": "2026-06-27T..." } }
```

**Response 403**: `{ "error": "L'accès à l'API est désactivé pour votre compte" }` (see `POST /api/auth/token`).

### DELETE /api/me/tokens/{id}

Revoke an API token by ID.

**Auth**: token or session

**Response 200**: `{ "ok": true }`


### POST /api/me/language

Set the interface language (`fr` or `en`). Stored in the `kanby_locale`
cookie and, when signed in, on the account so notifications reach the user
in their language. Works signed out (login page).

```json
{ "locale": "en" }
```

**Response 200**: `{ "ok": true, "locale": "en" }` — 400 for any other locale.

---

## MCP server

Kanby is also a remote **MCP server** (Model Context Protocol, Streamable HTTP, stateless,
JSON answers). See the README, section « Connecter Claude (MCP) ».

| Endpoint | Purpose |
|---|---|
| `POST /api/mcp` | JSON-RPC (`initialize`, `tools/list`, `tools/call`, `ping`). `Authorization: Bearer <OAuth access token or kbm_… personal token>`. 401 + `WWW-Authenticate: Bearer resource_metadata="…"` without a valid token; 403 when the account's MCP access is off. 120 requests/minute per connection. |
| `GET /.well-known/oauth-protected-resource[/api/mcp]` | RFC 9728 metadata. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata. |
| `POST /api/oauth/register` | RFC 7591 dynamic client registration (public clients, https or loopback redirect URIs). |
| `GET /oauth/authorize` | Sign-in + consent page (PKCE S256 required). |
| `POST /api/oauth/token` | `authorization_code` and `refresh_token` (rotating) grants. |
| `POST /api/oauth/revoke` | RFC 7009 revocation. |
| `GET /api/me/mcp` | `{ enabled, url, connections[] }` for the signed-in user. |
| `POST /api/me/mcp` | `{ label }` → `{ raw: "kbm_…", connection }` (raw token shown once; web session only). |
| `DELETE /api/me/mcp/{id}` | Revoke a connection. |

Administrators switch MCP per account with `PATCH /api/admin/users` `{ userId, mcpAccess }` (off by default).

---

## Boards

### GET /api/boards

List boards owned by the user and boards where the user is a member.
Day / week boards of a calendar are not listed here (see
[Board Calendar](#board-calendar)); every board carries `parentId`, `period`
and `periodStart` (null for a regular board).

**Auth**: token or session

**Response 200**:
```json
{
  "owned": [
    { "id": "ck...", "name": "My board", "type": "PERSONAL", "ownerId": "ck...", "createdAt": "...", "updatedAt": "...", "role": "OWNER", "_count": { "cards": 12 } }
  ],
  "member": [
    { "id": "ck...", "name": "Team board", "type": "TEAM", "ownerId": "ck...", "createdAt": "...", "updatedAt": "...", "role": "MEMBER", "_count": { "cards": 5 } }
  ]
}
```

### POST /api/boards

Create a board. Creates 3 default columns (À faire / En cours / Terminé).

**Auth**: token or session

```json
{ "name": "Project X", "type": "PERSONAL" }
```

**Response 201**:
```json
{
  "board": {
    "id": "ck...",
    "name": "Project X",
    "type": "PERSONAL",
    "ownerId": "ck...",
    "columns": [ { "id": "ck...", "name": "À faire", "kind": "TODO", "order": 0, "color": null }, ... ]
  }
}
```

**Response 403**: `{ "error": "Nombre maximal de tableaux atteint pour votre compte" }` — the user already owns
as many boards as an administrator allowed (restriction set from Kosmy Board; never for administrators).

### GET /api/boards/{id}

Get a full board with columns, cards, labels, and members.

**Auth**: token or session (must be board member; admin can view)

**Response 200**:
```json
{
  "board": {
    "id": "ck...",
    "name": "Project X",
    "type": "PERSONAL",
    "columns": [
      {
        "id": "ck...",
        "name": "À faire",
        "kind": "TODO",
        "order": 0,
        "color": "#3380fc",
        "cards": [
          {
            "id": "ck...",
            "title": "Task title",
            "description": null,
            "dueDate": "2026-06-27T12:00:00.000Z",
            "order": 0,
            "completedAt": null,
            "assignee": { "id": "ck...", "displayName": "Alice", "avatarUrl": null },
            "labels": [ { "label": { "id": "ck...", "name": "Bug", "color": "#f43f5e" } } ],
            "checklist": [ { "done": true }, { "done": false } ],
            "_count": { "checklist": 2, "comments": 1 }
          }
        ]
      }
    ],
    "labels": [ { "id": "ck...", "name": "Bug", "color": "#f43f5e" } ],
    "members": [ { "id": "ck...", "userId": "ck...", "role": "OWNER", "user": { "id": "ck...", "displayName": "Alice", "email": "alice@example.com", "avatarUrl": null } } ],
    "owner": { "id": "ck...", "displayName": "Alice", "email": "alice@example.com", "avatarUrl": null }
  }
}
```

### PATCH /api/boards/{id}

Update board name or type. Promoting to TEAM creates an owner membership.
Turning a TEAM board back into PERSONAL removes every other member and clears
their assignments on the board. An empty name returns 400.
A type change also applies to the board's calendar. The type of a day / week
board cannot be changed on its own (400).

**Auth**: token or session (must be board owner or admin)

```json
{ "name": "New name", "type": "TEAM" }
```

**Response 200**: `{ "board": { ... } }`

### DELETE /api/boards/{id}

Delete a board and all its data (cascade), including the day / week boards of
its calendar.

**Auth**: token or session (must be board owner or admin)

**Response 200**: `{ "ok": true }`

---

## Board Calendar

A board can hold **one board per day and one per week** (e.g. the board
"Elisa30" gets "Elisa30 — Mardi 24 novembre 2026" and
"Elisa30 — Semaine 48 · 23 → 29 nov. 2026"). Those day / week boards:

- are named automatically, in the language of the user who creates them;
- start with a copy of the board's columns and labels (no cards);
- have the board's owner, type and members. Members are managed for the
  whole calendar: inviting / removing someone on the board or on any of its
  day / week boards applies to all of them;
- are deleted with the board, and don't count toward the `maxBoards` limit.

Weeks start on Monday and are numbered following ISO 8601. Dates are calendar
days `YYYY-MM-DD` (no time zone).

### GET /api/boards/{id}/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD

Day / week boards whose period starts between `from` and `to` (inclusive, at
most ~400 days). Defaults to the weeks of the current month.

**Auth**: token or session (board member, or admin read-only)

**Response 200**:
```json
{
  "boards": [
    { "id": "ck...", "name": "Elisa30 — Mardi 24 novembre 2026", "period": "DAY", "date": "2026-11-24", "cardsCount": 4, "doneCount": 1 },
    { "id": "ck...", "name": "Elisa30 — Semaine 48 · 23 → 29 nov. 2026", "period": "WEEK", "date": "2026-11-23", "cardsCount": 0, "doneCount": 0 }
  ]
}
```

For a `WEEK`, `date` is the Monday of the week.

### POST /api/boards/{id}/calendar

Open the board of a day or a week, creating it if it does not exist yet. Any
date of the week can be given for `WEEK`.

**Auth**: token or session (board member)

```json
{ "period": "DAY", "date": "2026-11-24" }
```

**Response 201** (created) or **200** (already existed):
`{ "board": { "id": "ck...", "name": "...", "parentId": "ck...", "period": "DAY", "periodStart": "2026-11-24T00:00:00.000Z", ... }, "created": true }`

Errors: 400 for an invalid period / date, or when `{id}` is itself a day /
week board.

### POST /api/boards/{id}/reschedule

Move a day / week board (`{id}`) to another day / week. For a week board, any
day of the target week can be given. The date at the end of its automatic name
follows ("Elisa30 — Mardi 24 novembre 2026" → "Elisa30 — Jeudi 3 décembre
2026"); a name changed by hand is kept. Cards, columns and members don't change.

**Auth**: token or session (board member)

```json
{ "date": "2026-12-03", "swap": false }
```

**Response 200**: `{ "board": { ... }, "swapped": null }`

When the target day already has a board: **409**
`{ "error": "Ce jour a déjà un Kanban", "conflict": { "id": "ck...", "name": "..." } }`.
Send `"swap": true` to exchange the two boards; `swapped` is then the other
board, now on the original day.

Errors: 400 for an invalid date, or when `{id}` is not a day / week board.

### POST /api/boards/{id}/transfer

Transfer tasks of this board to another day (or week, for a week board) of
the same calendar — e.g. yesterday's unfinished tasks to today. The target
board is created if needed. Tasks keep their description, checklist,
comments and assignee; they land at the end of the column with the same name
(else the same kind, else the first column); their labels are matched by
name and created when missing. From the main board, tasks go to a day board.

**Auth**: token or session (board member)

```json
{ "date": "2026-11-25", "cardIds": ["ck..."] }
```

Without `cardIds`: every unfinished task (not in a "Done" column).

**Response 200**: `{ "board": { "id": "ck...", "name": "Elisa30 — Mercredi 25 novembre 2026" }, "moved": ["ck...", "ck..."] }`

### POST /api/cards/{id}/transfer

Same, for one task: `{ "date": "2026-11-25" }`.

**Response 200**: `{ "card": { ... }, "board": { "id": "ck...", "name": "..." } }` — 400 when the task is already on that day.

### GET /api/boards/{id}/history[?cardId=…&limit=…]

Date history, newest first (at most 200): tasks transferred (`CARD_MOVED`),
day / week boards moved (`BOARD_MOVED`), due dates changed (`DUE_DATE`). On a
main board: its whole calendar; on a day / week board: the changes involving
it; with `cardId`: the changes of that task.

**Auth**: token or session (board member, or admin read-only)

**Response 200**:
```json
{
  "items": [
    {
      "id": "ck...", "kind": "CARD_MOVED", "period": "DAY", "title": "Plonge",
      "cardId": "ck...", "fromBoardId": "ck...", "toBoardId": "ck...",
      "from": "2026-11-24", "to": "2026-11-25",
      "actor": { "id": "ck...", "displayName": "Manu", "avatarUrl": null },
      "createdAt": "2026-11-25T08:30:00.000Z"
    }
  ]
}
```

`from` / `to` are `null` for the main board (no date) or for no due date.

---

## Board Members

### GET /api/boards/{id}/members

List board members.

**Auth**: token or session (must be board member)

**Response 200**:
```json
{
  "members": [
    { "id": "ck...", "userId": "ck...", "role": "OWNER", "joinedAt": "...", "user": { "id": "ck...", "displayName": "Alice", "email": "alice@example.com", "avatarUrl": null } }
  ]
}
```

### POST /api/boards/{id}/members

Invite a member by userId or email. Only TEAM boards can be shared (400 on a
personal board). The member gets access to the board's whole calendar. Unknown or deactivated users return 404. The invited user
gets a notification.

**Auth**: token or session (must be board owner)

```json
{ "email": "bob@example.com" }
```

Or: `{ "userId": "ck..." }`

**Response 201**: `{ "member": { ... } }`

### DELETE /api/boards/{id}/members?userId={userId}

Remove a member. The owner can remove anyone except themself; any member can
remove **themself** (leave the board). The member's assignments on the board
are cleared. This applies to the board's whole calendar.

**Auth**: token or session (board owner, or the member themself)

**Response 200**: `{ "ok": true }`

---

## Columns

### POST /api/columns

Create a column.

**Auth**: token or session (must be board member)

```json
{ "boardId": "ck...", "name": "Review", "kind": "DOING" }
```

**Response 201**: `{ "column": { ... } }`

### PATCH /api/columns/{id}

Update column name, kind, order, or color.

- `order` is the **target index** (0-based): the column is moved there and
  every other column is shifted, so positions always stay `0..n-1`.
- `color` must be `#rrggbb` or `null`.
- Changing `kind` to/from `DONE` completes / reopens the column's cards.

**Auth**: token or session (must be board member)

```json
{ "name": "In review", "color": "#f59e0b", "order": 1 }
```

**Response 200**: `{ "column": { ... } }`

### DELETE /api/columns/{id}

Delete a column and all its cards.

**Auth**: token or session (must be board **owner**)

**Response 200**: `{ "ok": true }`

---

## Cards

### POST /api/cards

Create a card.

**Auth**: token or session (must be board member)

```json
{ "columnId": "ck...", "title": "Fix the bug" }
```

**Response 201**: `{ "card": { ... } }`

### GET /api/cards/{id}

Get card detail with labels, checklist, comments, assignee, and column info.

**Auth**: token or session (must be board member)

**Response 200**:
```json
{
  "card": {
    "id": "ck...",
    "title": "Fix the bug",
    "description": "Description here",
    "dueDate": "2026-06-27T12:00:00.000Z",
    "order": 0,
    "completedAt": null,
    "assignee": { "id": "ck...", "displayName": "Alice", "avatarUrl": null },
    "labels": [ { "label": { "id": "ck...", "name": "Bug", "color": "#f43f5e" } } ],
    "checklist": [ { "id": "ck...", "text": "Reproduce", "done": true, "order": 0 } ],
    "comments": [ { "id": "ck...", "text": "Looks good", "createdAt": "...", "author": { "id": "ck...", "displayName": "Alice", "avatarUrl": null } } ],
    "column": { "id": "ck...", "name": "À faire", "kind": "TODO" }
  }
}
```

### PATCH /api/cards/{id}

Update card fields and/or move to a different column.

**Auth**: token or session (must be board member)

```json
{
  "title": "Updated title",
  "description": "New description",
  "dueDate": "2026-07-01T12:00:00.000Z",
  "priority": 3,
  "columnId": "ck_target_column",
  "order": 2
}
```

`priority` is the task's importance, shown as a small colored square:
`0` none, `1` low, `2` medium, `3` high, `4` urgent (`null` = 0; anything
else returns 400). It can also be given when creating a card
(`POST /api/cards`).

`columnId` must belong to the same board (400 otherwise). `order` is the
**target index** in the column; the other cards of both columns are re-indexed
in one transaction (same as `POST /api/cards/{id}/move`). `dueDate` accepts
`YYYY-MM-DD` (stored as that calendar day) or an ISO date; an invalid date
returns 400; `null` clears it.

Moving into a DONE column sets `completedAt`. Moving out of DONE clears it.
Reordering inside a DONE column keeps the original completion date.

**Response 200**: `{ "card": { ... } }`

### POST /api/cards/{id}/move

Move a card to a position. Recommended for drag & drop.

**Auth**: token or session (must be board member)

```json
{ "columnId": "ck_target_column", "index": 0 }
```

`index` is 0-based and clamped to the column size. Both columns are
re-indexed in a single transaction.

**Response 200**: `{ "card": { ... } }`

### DELETE /api/cards/{id}

Delete a card.

**Auth**: token or session (must be board member)

**Response 200**: `{ "ok": true }`

### POST /api/cards/{id}/labels

Toggle a label on a card (attach if not present, detach if present). The
label must belong to the card's board (400 otherwise).

**Auth**: token or session (must be board member)

```json
{ "labelId": "ck..." }
```

**Response 200**: `{ "attached": true }` or `{ "attached": false }`

### POST /api/cards/{id}/assign

Assign or unassign a user. The user must be a member (or the owner) of the
board — 400 otherwise. The assignee is notified.

**Auth**: token or session (must be board member)

```json
{ "userId": "ck..." }
```

To unassign: `{ "userId": null }`

**Response 200**: `{ "card": { "id": "ck...", "assignee": { ... } } }`

---

## Checklist

### POST /api/checklist

Add a checklist item to a card.

**Auth**: token or session (must be board member)

```json
{ "cardId": "ck...", "text": "Write tests" }
```

**Response 201**: `{ "item": { "id": "ck...", "cardId": "ck...", "text": "Write tests", "done": false, "order": 0 } }`

### PATCH /api/checklist/{id}

Update a checklist item.

**Auth**: token or session (must be board member)

```json
{ "done": true }
```

Or: `{ "text": "Updated text", "order": 1 }`

**Response 200**: `{ "item": { ... } }`

### DELETE /api/checklist/{id}

Delete a checklist item.

**Auth**: token or session (must be board member)

**Response 200**: `{ "ok": true }`

---

## Comments

### POST /api/comments

Add a comment to a card.

**Auth**: token or session (must be board member)

```json
{ "cardId": "ck...", "text": "This looks good!" }
```

**Response 201**:
```json
{ "comment": { "id": "ck...", "cardId": "ck...", "text": "This looks good!", "createdAt": "...", "author": { "id": "ck...", "displayName": "Alice", "avatarUrl": null } } }
```

### DELETE /api/comments/{id}

Delete a comment. Author, board owner, or admin can delete.

**Auth**: token or session (comment author, board owner, or admin)

**Response 200**: `{ "ok": true }`

---

## Labels

### POST /api/labels

Create a label on a board.

**Auth**: token or session (must be board member)

```json
{ "boardId": "ck...", "name": "Urgent", "color": "#f43f5e" }
```

Color must be one of: `#f43f5e`, `#f59e0b`, `#10b981`, `#06b6d4`, `#3380fc`, `#8b5cf6`, `#ec4899`, `#6366f1`, `#64748b`.

**Response 201**: `{ "label": { "id": "ck...", "boardId": "ck...", "name": "Urgent", "color": "#f43f5e" } }`

### PATCH /api/labels/{id}

Update a label.

**Auth**: token or session (must be board member)

```json
{ "name": "Critical", "color": "#ef4444" }
```

**Response 200**: `{ "label": { ... } }`

### DELETE /api/labels/{id}

Delete a label.

**Auth**: token or session (must be board **owner**)

**Response 200**: `{ "ok": true }`

---

## Users Search

### GET /api/users/search?q={query}

Search users by email or display name. Excludes self, active only, max 8 results.

**Auth**: token or session

**Response 200**:
```json
{
  "users": [ { "id": "ck...", "displayName": "Bob", "email": "bob@example.com", "avatarUrl": null } ]
}
```

---

## Admin

All admin endpoints require the user to have `globalRole: "ADMIN"`.

### GET /api/admin/users

List all users with counts.

**Auth**: token or session (admin)

**Response 200**:
```json
{
  "users": [
    { "id": "ck...", "email": "alice@example.com", "displayName": "Alice", "avatarUrl": null, "globalRole": "USER", "active": true, "createdAt": "...", "_count": { "ownedBoards": 3, "apiTokens": 1 } }
  ]
}
```

### POST /api/admin/users

Create a new user (admin creates account).

**Auth**: token or session (admin)

```json
{ "email": "new@example.com", "displayName": "New User", "password": "temp123", "globalRole": "USER" }
```

Created user gets `mustChangePwd: true`. Minimum password: 8 chars (same rule
as registration).

**Response 201**: `{ "user": { ... } }`

### PATCH /api/admin/users

Update a user: activate/deactivate, change the global role, or set a
temporary password (the user must change it at next sign-in).

**Auth**: token or session (admin)

```json
{ "userId": "ck...", "active": false }
{ "userId": "ck...", "globalRole": "ADMIN" }
{ "userId": "ck...", "password": "temporary-1" }
```

You cannot deactivate yourself or remove your own admin role. Unknown user → 404.

**Response 200**: `{ "user": { ... } }`

### DELETE /api/admin/users/{id}

Delete a user account (cascade: their boards, comments and tokens).

**Auth**: token or session (admin)

Cannot delete self. Unknown user → 404.

**Response 200**: `{ "ok": true }`

### GET /api/admin/boards

List all boards across all users.

**Auth**: token or session (admin)

**Response 200**:
```json
{
  "boards": [
    { "id": "ck...", "name": "Board name", "type": "TEAM", "updatedAt": "...", "owner": { "id": "ck...", "displayName": "Alice", "email": "alice@example.com" }, "_count": { "cards": 12, "members": 3 } }
  ]
}
```

### GET /api/admin/settings · PATCH /api/admin/settings

Instance settings. Public sign-up can be opened or closed without
redeploying; once set here it takes priority over `ALLOW_REGISTRATION`.

**Auth**: token or session (admin)

```json
{ "allowRegistration": false }
```

**Response 200**: `{ "settings": { "allowRegistration": false, "envDefault": true } }`

### GET /api/admin/stats

Global statistics.

**Auth**: token or session (admin)

**Response 200**:
```json
{ "users": 15, "boards": 8, "activeTasks": 42, "completedTasks": 120 }
```

---

## AI agent

The agent answers the people the admin gave access to (Admin → AI agent). Its
tools call the routes above, as the user, so they follow the same rules.

### POST /api/ai/chat

Body: `{ "messages": [{ "role": "user" | "assistant", "content": "..." }], "context"?: { "path", "boardId", "cardId" } }`
(last 30 messages, the last one from the user).

Response `200`:
```json
{
  "reply": "Le tableau **Courses** est prêt.",
  "actions": ["Tableau « Courses » créé"],
  "confirmations": [{ "id": "…", "title": "Supprimer cette carte ?", "detail": "« … »" }],
  "reveals": [{ "label": "Mot de passe temporaire de lea@…", "value": "…" }],
  "navigate": "/boards/…" ,
  "changed": true,
  "fallback": null
}
```
`403` no access · `400` not configured · `424` the AI provider failed (message in the
user's language) · `429` more than 20 messages a minute.

### POST /api/ai/confirm

Body: `{ "id": "<confirmation id>", "accept": true | false }`. Runs (or drops) a
deletion the agent prepared. Only the person who asked, within 30 minutes, once.
`410` unknown or expired.

### GET /api/admin/ai · PATCH /api/admin/ai

Admin only. Settings: `enabled`, `name`, `access` (`all` | `selected` | `none`),
`provider` (`anthropic` | `openrouter` | `openai` | `mistral` | `ollama`), `models`
(one per provider), `keys` (a string sets a key, `""`/`null` removes it, absent keeps
it — keys are never returned, only `{ set, source, variable }`), `ollamaUrl`,
`fallbackProvider`, `fallbackModel`, `effort` (`low` | `medium` | `high`),
`instructions`, `allowDelete`, `allowAdmin`.

Per-user access: `PATCH /api/admin/users` with `{ "userId", "aiAccess": true }`.

### POST /api/admin/ai/test · GET /api/admin/ai/models?provider=

A tiny exchange with the saved model (and the fallback); the models of a provider
that can use tools.

---

## Widget

### GET /api/widget/summary

Get a summary of the user's due tasks. Used by Dashy integration.

**Auth**: Bearer token (`kbt_...`) via header or `?token=` query param.

**Response 200**:
```json
{
  "dueToday": [ { "id": "ck...", "title": "Task", "dueDate": "...", "boardId": "ck...", "boardName": "Board", "boardType": "TEAM" } ],
  "overdue": [],
  "upcoming": [],
  "counts": { "dueToday": 1, "overdue": 0, "upcoming": 3, "totalOpen": 5 }
}
```

---

## Dashy Integration Guide

Kanby's API is designed to be fully controllable from an external dashboard
like [Dashy](https://github.com/PetitOursManu/Dashy). All CRUD operations on
boards, columns, cards, labels, checklists, comments, and members are available
via Bearer token auth.

### Setup

1. **Create an API token** on the Kanby instance:
   - Log in to Kanby → Profile → API tokens → generate a token labeled "Dashy"
   - Or use the API: `POST /api/auth/token` with `{ email, password, label: "Dashy" }`

2. **Store the token securely** in Dashy's config (encrypted at rest). The
   token is a `kbt_`-prefixed string, shown only once.

3. **Health check** before making API calls:
   ```
   GET /api/health → { "status": "ok" }
   ```

### Authenticated requests

All requests must include the header:
```
Authorization: Bearer kbt_<token>
```

### Key endpoints for dashboard control

| Action | Method | Endpoint |
|--------|--------|----------|
| Verify connection | GET | `/api/health` |
| Login (get token) | POST | `/api/auth/token` |
| List boards | GET | `/api/boards` |
| Board detail (full) | GET | `/api/boards/{id}` |
| Create board | POST | `/api/boards` |
| Create card | POST | `/api/cards` |
| Move card | PATCH | `/api/cards/{id}` (`columnId` + `order`) |
| Create column | POST | `/api/columns` |
| Reorder columns | PATCH | `/api/columns/{id}` (`order`) |
| Task summary (read-only) | GET | `/api/widget/summary` |

### Read-only summary

For a lightweight dashboard widget that only shows task counts (due today,
overdue, upcoming), use the existing widget endpoint:

```
GET /api/widget/summary
Authorization: Bearer kbt_...
```

This returns a compact JSON summary without the full board payload — ideal for
a dashboard tile.

### Full control

For full CRUD control (create/edit/delete boards, cards, columns, etc.), use
the regular API endpoints documented above. The Bearer token gives the same
access level as the web app — there are no reduced-scope tokens.

---

## Security Notes

- **HTTPS**: use a reverse proxy (Nginx, Caddy, Traefik) in production.
- **Token storage**: tokens are SHA-256 hashed at rest. The raw `kbt_` token is
  shown only once — store it securely on the client.
- **Token revocation**: tokens can be revoked from the web Profile page or via
  `POST /api/auth/revoke`. Revocation is immediate.
- **No rate limiting**: Kanby does not implement rate limiting. Configure rate
  limiting at the reverse proxy level for production deployments.
- **CORS**: not configured (mobile apps don't need CORS). If a web-based client
  needs cross-origin access, configure CORS at the reverse proxy level.