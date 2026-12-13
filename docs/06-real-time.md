# 6. Real time (Socket.IO)

Every event exchanged between the browser and the server. The connection itself (origin,
session) is described in [02-server.md](02-server.md#socketio).

- [The front's connections](#the-fronts-connections)
- [Game: client → server](#game-client--server)
- [Game: server → client](#game-server--client)
- [Private chat and online status](#private-chat-and-online-status)
- [Notifications](#notifications)
- [A multiplayer game, step by step](#a-multiplayer-game-step-by-step)

---

## The front's connections

| Connection | Opened by | Lifetime | Used for |
| --- | --- | --- | --- |
| **Site connection** | `socketPartage.js` (`useSocketPartage`) | as long as a component uses it | private chat, online status, `social:update`, `lobby:invite` |
| **Game connection** | `solo.jsx`, `multiplayer.jsx`, `lobby.jsx` | while the page is open | a game room, or the lobby list |

They all go through the same session check. Each socket joins the `user:<id>` room, so a message
sent to a player reaches all their tabs.

**Acknowledgements**: some events take a callback function as their last argument. The server
answers it with `{ ok: true, … }` or `{ error: 'code' }`.

```js
socket.emit("room:chat", "hello", (reply) => { if (reply.error) … });
```

---

## Game: client → server

| Event | Data | Reply | Effect |
| --- | --- | --- | --- |
| `join` | `{ room, create?, maxPlayers?, password? }` | `room:state` + `room:chat:history`, or `room:error` | Join or create a multiplayer lobby |
| `join:solo` | — | `room:state` | Creates a solo room |
| `rooms:list` | callback | `[{ name, players, maxPlayers, state, private }]` | Public lobbies. `lobby.jsx` asks again every 3 s. |
| `start` | — | `countdown`, then `game:started` | Start (leader only) |
| `input` | `'left' \| 'right' \| 'rotate' \| 'softDrop' \| 'hardDrop'` | `state` | Player key (30 per second at most) |
| `pause`, `resume` | — | `room:state` | Solo only |
| `leave` | — | — | Leave the room |
| `room:chat` | text (300 characters at most), callback | `{ ok }` or `{ error }` | Message in the lobby chat |
| `room:invite` | `{ userId }`, callback | `{ ok }` or `{ error }` | The leader invites a player; the guest receives `lobby:invite` |
| `room:play` | callback | `{ ok }` + `room:state`, or `{ error }` (`room_full`, `game_in_progress`, `not_spectator`) | A spectator takes a seat for the next round, while the lobby waits |

---

## Game: server → client

| Event | Recipients | Data |
| --- | --- | --- |
| `room:state` | the room | `{ players: [names], leader, state, maxPlayers, spectators: [names], members: [{ name, userId, connected, spectator }] }` |
| `room:error` | one socket or the room | `{ code }` (list in [05-game-engine.md](05-game-engine.md#limits-and-error-codes)) |
| `countdown` | the room | `{ seconds }`: 3, 2, 1 |
| `game:started` | the room | `{}` |
| `state` | the player | their game: `{ grid, score, level, lines, locks, penaltyIn, penaltyOut, state, currentPiece, nextPiece, ghost }` |
| `spectrum` | the room | `{ name, spectrum: [10 heights], penalty, score }` after each lock of a player |
| `player:lost` | the room | `{ name }`: player eliminated |
| `game:ended` | the room | `{ winner: name \| null, scores: [{ name, score, userId }] }` |
| `spectate:top` | spectators | `{ players: [{ name, score, alive, userId }], total }` |
| `spectate:state` | spectators | `{ name, state }`: grid of a followed player |
| `room:chat` | the room | `{ id, name, userId, content, at }` |
| `room:chat:history` | the newcomer | the last 50 lobby messages |
| `achievement:unlocked` | the player (solo) | `{ id, score }`: an achievement was just reached in this solo game (`game/achievements.js`); already saved. Several can arrive for the same move. |

**Received grid**: the server's piece ids (`1`–`7`, `8` = garbage) are converted to front ids by
`pieceIds.js` (`convertirEtatServeur`).

---

## Private chat and online status

On the site connection. How it works: [07-social-and-chat.md](07-social-and-chat.md).

### Client → server (with callback)

| Event | Data | Reply |
| --- | --- | --- |
| `chat:conversations` | — | `{ conversations: [{ user, lastMessage, unread, online }] }` |
| `chat:open` | `{ userId }` | `{ user, online, blocked, friends, relationship, messages, hasMore }`. Marks the conversation as read. |
| `chat:history` | `{ userId, beforeId }` | `{ messages, hasMore }`: 50 older messages |
| `chat:send` | `{ to, content }` | `{ message }` (between friends only, 500 characters at most) |
| `chat:read` | `{ userId }` | `{ ok }` |
| `chat:unread` | — | `{ count }` |
| `chat:typing` | `{ to, typing }` | no reply |
| `chat:invite` | `{ to, lobby }` | `{ ok }`: invitation to play, between friends |
| `chat:online` | — | `{ users: [{ id, username, avatarUrl }] }`: players online (without yourself, deleted accounts or blocks), by username |

Error codes: `invalid_user`, `blocked`, `not_friends`, `empty`, `too_long`, `rate_limited`,
`invalid`, `internal`.

### Server → client

| Event | Recipients | Data |
| --- | --- | --- |
| `chat:message` | both players, all their tabs | the message |
| `chat:read` | the sender | `{ by }`: their messages were read |
| `chat:typing` | the recipient | `{ from, typing }` |
| `chat:presence` | the players who have a conversation with them | `{ userId, online }` |
| `chat:online:changed` | everybody | nothing: a player came or left, ask `chat:online` again |

---

## Notifications

| Event | Sent when | Used by |
| --- | --- | --- |
| `social:update` | the player's friends, requests or blocks changed (by them or by the other player) | `useSocialUpdates`: the Friends page, the profiles and the bell reload |
| `lobby:invite` | `{ lobby, from: { id, username }, isPrivate }`: invitation to a lobby from its leader or from a friend | the bell (`components.jsx`), which keeps it for 10 min and takes the player into the lobby |

---

## A multiplayer game, step by step

```text
Alice (leader)                     server                           Bob
   │ join { room: "room", create }   │                                │
   │────────────────────────────────▶│ room:state (Alice)             │
   │◀────────────────────────────────│                                │
   │                                 │◀─────────── join { room } ──────│
   │◀──────── room:state (Alice, Bob) ──────────────────────────────▶│
   │ start                           │                                │
   │────────────────────────────────▶│ countdown 3, 2, 1 ────────────▶│
   │◀────────────────────────────────│ game:started, state ──────────▶│
   │ input "left"                    │                                │
   │────────────────────────────────▶│ state (Alice)                  │
   │◀────────────────────────────────│                                │
   │        … Alice locks a piece and clears 3 lines …                │
   │◀──────── spectrum (Alice) ──────────────────────────────────────▶│
   │                                 │ 2 garbage lines pending for Bob│
   │                                 │ (they fall at his next lock)   │
   │        … Bob cannot place a piece any more …                     │
   │◀──────── player:lost (Bob) ─────────────────────────────────────▶│
   │◀──────── game:ended { winner: "Alice" } ────────────────────────▶│
   │◀──────── room:state (lobby) ────────────────────────────────────▶│
   │                                 │ game saved in the database     │
```
