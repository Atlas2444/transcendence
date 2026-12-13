# 7. Social and chat

Friends, friend requests, blocks, private messages, online status and invitations to play.

- [Files](#files)
- [Relationship between two players](#relationship-between-two-players)
- [Friend requests](#friend-requests)
- [Blocks](#blocks)
- [Live updates (social:update)](#live-updates-socialupdate)
- [Private messages](#private-messages)
- [Online status](#online-status)
- [Invitations to play](#invitations-to-play)
- [Privacy](#privacy)

---

## Files

| Side | File | Role |
| --- | --- | --- |
| back | `social/socialRoutes.js` | `/api/social/*` routes ([04-http-api.md](04-http-api.md#social--apisocial)) |
| back | `database/queries/social.queries.js` | Friendships, requests, blocks in the database |
| back | `chat/chat.js` | Private chat and online status, on Socket.IO (`createChat(io)`) |
| back | `database/queries/chat.queries.js` | Messages in the database |
| back | `server.js` | `room:invite`, sending `social:update` |
| front | `friend.jsx` | Friends page: list with status, received and sent requests, search, blocked players |
| front | `playerProfile.jsx` | Friendship buttons on a player's profile |
| front | `messages.jsx` | Messages page: conversations, discussion, players online |
| front | `components.jsx` | The bell: friend requests, unread messages, invitations |
| front | `useSocialUpdates.js`, `useJoueursEnLigne.js`, `useChatNonLus.js` | Real-time hooks |

---

## Relationship between two players

In the database:

- **`friendships`**: `(requester_id, addressee_id, status)`, with `status` = `pending` or
  `accepted`. **Only one row per pair**, whatever the direction. This is guaranteed by the
  primary key and by the `trg_friendships_no_reverse_pair` trigger, which refuses the reverse
  row.
- **`blocks`**: `(blocker_id, blocked_id)`. A block is one-way in the database, but its effects
  apply both ways.

`getRelationship(me, other)` sums up the relationship, as seen by the logged-in player:

| Value | Meaning | Profile buttons |
| --- | --- | --- |
| `none` | no relationship | Add friend, Block |
| `request_sent` | I sent a request | Cancel the request |
| `request_received` | they sent me a request | Accept, Decline |
| `friends` | friends | Message, Remove friend, Block |
| `you_blocked` | I blocked them | Unblock |
| `blocked` | they blocked me (we do not say who blocked whom) | Block only (no friend request possible) |

---

## Friend requests

`sendFriendRequest(from, to)` returns a result, which the route turns into a response:

| Result | Case | HTTP response |
| --- | --- | --- |
| `sent` | request created | `201` |
| `accepted` | **the other player had already sent me a request**: it is accepted instead | `200` |
| `already_friends` / `already_sent` | nothing changes | `409` |
| `blocked` | one of the two blocked the other | `403` |
| `self` / `not_found` | yourself, or a player who does not exist | `400` / `404` |

Two crossed requests sent at the same moment give a friendship, without an error.

Then:

- `acceptFriendRequest` and `declineFriendRequest` handle a received request;
- `cancelFriendRequest` cancels a sent request;
- `removeFriend` deletes the friendship both ways. The front asks for confirmation first
  (`FenetreConfirmation`).

---

## Blocks

`blockUser(me, them)`:

- deletes the friendship or the pending request between the two;
- then prevents friend requests (`403 BLOCKED`), messages (`blocked`) and lobby invitations
  (`invite_blocked`), **both ways**;
- removes each one from the other's "players online" list.

Old messages stay in the database. You cannot block yourself, and the database also refuses it
with a `CHECK` constraint.

---

## Live updates (`social:update`)

After every social action, the route calls `notify([me, them])`. `server.js` then sends
`social:update` to the `user:<id>` room of each one, on all their tabs.

On the front, `useSocialUpdates(callback)` listens to this event:

| Page | What it reloads |
| --- | --- |
| Friends (`friend.jsx`) | friends, requests, blocked players |
| A player's profile (`playerProfile.jsx`) | the relationship, without reloading the page. Example: when Bob accepts, Alice sees "Friend" right away. |
| Messages (`messages.jsx`) | the relationship with the player of the conversation (you can no longer write to a removed friend) |
| Bell (`components.jsx`) | received requests. It also reloads every 30 s, when coming back to the tab and on every page change. |

---

## Private messages

`chat/chat.js`, on the site's Socket.IO connection. The list of events is in
[06-real-time.md](06-real-time.md#private-chat-and-online-status).

### Rules

- A **conversation** is simply the messages between two players (`messages` table): there is no
  conversations table.
- **You can only write to your friends** (`not_friends` otherwise). An old conversation with a
  player who is no longer a friend stays **readable**, but you can no longer answer in it, nor
  show them you are typing.
- Blocks are checked both ways.
- A message is 1 to **500 characters**, without leading or trailing spaces. The database accepts
  up to 1000 characters, as a safety margin.
- **10 messages per 10 s** at most (invitations included).
- A deleted account disappears from the conversations: its messages are erased.

### How it works

| Action | What happens |
| --- | --- |
| Open a conversation (`chat:open`) | Returns the last 50 messages, the relationship and the online status; marks the received messages as read, and the other player receives `chat:read` ("Seen") |
| Load older history (`chat:history`) | 50 messages older than `beforeId` (`CHAT_PAGE_SIZE`, `hasMore`) |
| Send (`chat:send`) | Saved, then `chat:message` to both players on all their tabs |
| Type (`chat:typing`) | "is typing…" on the other side, between friends only |
| Unread | `chat:unread` (total) and `unread` per conversation; `useChatNonLus.js` feeds the bell |

---

## Online status

The chat keeps `online`: player id → **number of open connections**, because a player can have
several tabs.

- **First tab opened**: the player goes online.
  - `chat:presence { online: true }` is sent to their conversation contacts.
  - `chat:online:changed` is sent to everybody.
- **Last tab closed**: the same with `online: false`. `server.js` saves `lastSeenAt`.

On the front:

- **`useJoueursEnLigne.js`**: asks `chat:online`, and asks again on every `chat:online:changed`
  (grouped over 300 ms) and on reconnection. `statut(id, lastSeenAt)` returns
  `{ online, vuLe }`.
- **`StatutEnLigne`** (`ui.jsx`) shows a dot: "Online", or "Offline · seen 2 hours ago". On the
  Friends page, only the duration is shown (`dureeSeule`).
- This status appears:
  - on the Friends page;
  - on a friend's profile;
  - in Messages;
  - in the "Players online" module.

---

## Invitations to play

Two ways to invite, which both end up in the guest's **bell**
(`lobby:invite { lobby, from, isPrivate }`). The invitation is kept there **10 minutes**; one
click takes the guest into the lobby.

| From | Event | Conditions |
| --- | --- | --- |
| A lobby (member list, player search) | `room:invite { userId }` | Be the **leader**; in the lobby (not during a game); free seat; no block; 10 per 10 s. The guest joins a private lobby **without the password**. |
| The Messages page ("Invite to play") | `chat:invite { to, lobby }` | Be friends; valid lobby name. No message is added to the conversation. |

---

## Privacy

| Information | Visible to |
| --- | --- |
| Email | nobody but the player |
| Username, avatar, sign-up date, stats, games | everybody |
| Online / offline | everybody (except when blocked) |
| Last seen (`lastSeenAt`) | **friends only** |
| Messages | the two players of the conversation |
