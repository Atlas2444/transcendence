import 'dotenv/config';
import { Server } from 'socket.io';
import { RoomManager } from './game/RoomManager.js';
import { createMatchRecorder } from './game/matchRecorder.js';
import { createAchievementTracker } from './game/achievements.js';
import { createStatsHandler } from './stats/statsRoutes.js';
import { getSessionUser, AuthError } from './auth/authService.js';
import { updateLastSeen, deleteOldTwoFactorCodes, getUnlockedAchievements, unlockAchievement, getPublicProfile, isBlockedBetween, DELETED_USERNAME_PREFIX } from './database/queries/index.js';
import { createAuthHandler } from './auth/authRoutes.js';
import { handleAvatarRequest } from './auth/avatarFiles.js';
import { createSocialHandler } from './social/socialRoutes.js';
import { createSettingsHandler } from './settings/settingsRoutes.js';
import { createTwoFactorHandler } from './auth/twoFactorRoutes.js';
import { initDatabase } from './database/db.js';
import { parseRequestUrl, sendJson, extractToken, isAllowedOrigin } from './auth/httpHelper.js';
import { RoomError } from './game/Room.js';
import { createChat } from './chat/chat.js';
import http from 'node:http';

const PORT = process.env.PORT ?? 3000;
const MAX_INPUT_PER_SECONDS = 30;
const ROOM_CHAT_MAX_PER_WINDOW = 5;
const ROOM_CHAT_WINDOW_MS = 5000;
const INVITE_MAX_PER_WINDOW = 10; // lobby invitations: 10 per 10 s window
const INVITE_WINDOW_MS = 10_000;
const handleAuthRequest = createAuthHandler({
	// `io` is created further down: it exists when a request arrives.
	onSessionsRevoked: (userId, options) => closeUserSockets(userId, options),
	onAccountDeleted: (userId) => achievements.forget(userId),
	// New username: the connections already open use it from now on (game, lobby chat, invitations).
	// A seat already taken in a room keeps the old name until the player leaves it.
	onUsernameChanged: (userId, username) => {
		for (const socket of userSockets(userId)) socket.data.user.username = username;
	},
});
// Personal Socket.IO room of a logged-in player (game rooms only accept
// [A-Za-z0-9_-]: no possible collision with "user:<id>").
const userRoom = (userId) => `user:${userId}`;
const handleSocialRequest = createSocialHandler({
	// `io` is created further down: it exists when a request arrives.
	notify: (userIds) => {
		for (const id of new Set(userIds)) io.to(userRoom(id)).emit('social:update');
	},
});
const handleSettingsRequest = createSettingsHandler();
const handleTwoFactorRequest = createTwoFactorHandler();
const handleStatsRequest = createStatsHandler();
// Public address of the site (e.g. "https://c2r11p6:8443"), used by the front for the links
// to share (lobby link). Empty: the front keeps the address shown in the browser.
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

// Origins allowed for Socket.IO and for the HTTP requests that change something
// (see isAllowedOrigin), separated by commas (e.g. "https://localhost:8443").
const ALLOWED_ORIGINS = (process.env.CLIENT_ORIGIN || '')
	.split(',')
	.map((origin) => origin.trim())
	.filter(Boolean);

if (ALLOWED_ORIGINS.length === 0) {
	if (process.env.NODE_ENV === 'production') {
		throw new Error('CLIENT_ORIGIN is required in production (comma-separated list of allowed origins)');
	}
	console.warn('[socket.io] CLIENT_ORIGIN is empty: every origin is accepted (dev only)');
}

const server = http.createServer(async (req, res) => {
	try {
		// URL parsed only once for every handler; invalid -> 400.
		const url = parseRequestUrl(req);
		if (!url) {
			return sendJson(res, 400, { error: 'Bad Request' });
		}
		// POST / PATCH / DELETE... from another site (another port of the machine): refused
		if (url.pathname.startsWith('/api/') && !isAllowedOrigin(req, ALLOWED_ORIGINS)) {
			return sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' });
		}
		const avatarHandled = await handleAvatarRequest(req, res, { url });
		if (avatarHandled) return;
		if (await handleTwoFactorRequest(req, res, url) !== false) {
			return;
		}
		const handlebyAuth = await handleAuthRequest(req, res, url);
		if (handlebyAuth !== false) {
			return;
		}
		const handlebySocial = await handleSocialRequest(req, res, url);
		if (handlebySocial !== false) {
			return;
		}
		if (await handleSettingsRequest(req, res, url) !== false) {
			return;
		}
		if (await handleStatsRequest(req, res, url) !== false) {
			return;
		}
		if (url.pathname === '/api/config' && req.method === 'GET') {
			return sendJson(res, 200, { publicUrl: PUBLIC_URL || null });
		}
		if (req.url?.startsWith('/socket.io')) {
			return;
		}
		res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ error: 'Not Found' }));
	} catch (err) {
		console.error(err);
		if (!res.headersSent) {
			res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ error: 'Internal server error' }));
		} else {
			res.end();
		}
	}
});

const io = new Server(server, {
	cors: { origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : true, credentials: true },
	allowRequest: (req, callback) => {
		const origin = req.headers.origin;
		if (ALLOWED_ORIGINS.length === 0 || !origin || ALLOWED_ORIGINS.includes(origin))
			return callback(null, true);
		callback('Origin not allowed', false);
	},
});

// Achievements (solo score): unlocked during the game, announced to the player at once
// ('achievement:unlocked' { id, score }) and saved.
const achievements = createAchievementTracker({
	loadUnlocked: async (userId) => (await getUnlockedAchievements(userId)).map((a) => a.achievementId),
	unlock: unlockAchievement,
	notify: (socketId, achievement) => io.to(socketId).emit('achievement:unlocked', achievement),
});

const manager = new RoomManager({
	broadcast: (roomName, event, payload) => io.to(roomName).emit(event, payload),
	sendTo: (socketId, event, payload) => io.to(socketId).emit(event, payload),
	onFinished: createMatchRecorder(),
	onSoloScore: (player) => {
		if (player.userId != null) achievements.check(player.userId, player.socketId, player.game.score);
	},
	// The player joined the lobby from a new connection: the old one is no longer in it
	onReplaced: (oldSocketId, roomName) => {
		io.sockets.sockets.get(oldSocketId)?.leave(roomName);
		io.to(oldSocketId).emit('room:error', { code: 'replaced' });
	},
});

// Socket.IO is reserved for logged-in players: the session cookie is sent with the connection.
// Without a valid session (missing, expired, fake token, deleted account...), the connection is
// refused (the client gets connect_error "unauthorized"). Each account therefore plays under its
// username, and every game is saved.
// Never throw here: an error in this async middleware would stop the server.
io.use(async (socket, next) => {
	try {
		const user = await getSessionUser(extractToken(socket.request));
		socket.data.user = { id: user.id, username: user.username };
		next();
	} catch (err) {
		if (!(err instanceof AuthError)) console.error('[socket.io] session check failed:', err);
		next(new Error('unauthorized'));
	}
});

/** Open Socket.IO connections of an account (its personal room "user:<id>"). */
function userSockets(userId) {
	const ids = io.sockets.adapter.rooms.get(userRoom(userId)) ?? [];
	return [...ids].map((id) => io.sockets.sockets.get(id)).filter(Boolean);
}

/**
 * Closes the Socket.IO connections of an account whose sessions were just closed (logout,
 * password change, account deletion): the session is only checked when the socket opens, so
 * without this an old tab or device would keep chatting/playing and stay "online".
 * keepToken: the connections opened with this token are kept (browser that changed the password,
 * it gets the new cookie). The 'disconnect' handlers do the usual cleaning (presence, game seat).
 */
function closeUserSockets(userId, { keepToken } = {}) {
	for (const socket of userSockets(userId)) {
		if (keepToken && extractToken(socket.request) === keepToken) continue;
		socket.disconnect(true);
	}
}

// Live private chat (chat/chat.js): same connections as the game
const onChatConnection = createChat(io);

// In-game name: always the account username (impossible to play under someone else's name).
const playerOf = (socket) => ({
	name: socket.data.user.username,
	userId: socket.data.user.id,
});

/** Sends room:error to the socket (code "internal" for an unexpected error, logged). */
function sendError(socket, err) {
	if (err instanceof RoomError) {
		socket.emit('room:error', {code: err.code});
	} else {
		console.error(err);
		socket.emit('room:error', {code: 'internal'});
	}
}

io.on('connection', (socket) => {
	// Live social updates (friend requests, friends, blocks) for this player.
	socket.join(userRoom(socket.data.user.id));
	onChatConnection(socket);
	/** Removes the socket from its game room and tells the room. */
	const leaveRoom = () => {
		const room = manager.leave(socket.id);
		if (!room) return;
		socket.leave(room.name);
		if (!room.isEmpty) room.broadcastState();
	};
	socket.on('join', (payload) => {
		try {
			const { room: roomName, create, maxPlayers, password } = payload ?? {};
			const { name, userId } = playerOf(socket);
			const room = manager.join(roomName, socket.id, name, userId, {
				create: create === true,
				maxPlayers,
				password,
			});
			socket.join(room.name);
			room.broadcastState();
			// Lobby chat: messages sent before we arrived
			socket.emit('room:chat:history', manager.chatHistory(socket.id));
		} catch (err) {
			sendError(socket, err);
		}
	});
	socket.on('join:solo', () => {
		try {
			const { name, userId } = playerOf(socket);
			const room = manager.joinSolo(socket.id, name, userId);
			// Achievements already unlocked: read now, while the player starts the game
			achievements.load(userId);
			socket.join(room.name);
			room.broadcastState();
		} catch (err) {
			sendError(socket, err);
		}
	});
	// List of public lobbies (lobby page): answered through the acknowledgement
	socket.on('rooms:list', (callback) => {
		if (typeof callback === 'function') callback(manager.list());
	});
	socket.on('leave', leaveRoom);
	socket.on('start', () => {
		try {
			manager.start(socket.id);
		} catch (err) {
			sendError(socket, err);
		}
	});
	// Spectator who takes a seat for the next round ("Join the next game" button), while the lobby
	// waits: reply { ok } or { error: code } (room_full, game_in_progress, not_spectator...).
	socket.on('room:play', (callback) => {
		const reply = typeof callback === 'function' ? callback : () => {};
		try {
			const room = manager.playNext(socket.id);
			room.broadcastState();
			reply({ ok: true });
		} catch (err) {
			if (err instanceof RoomError) return reply({ error: err.code });
			console.error(err);
			reply({ error: 'internal' });
		}
	});
	// Pause / resume (solo only; an impossible request is ignored)
	socket.on('pause', () => manager.pause(socket.id));
	socket.on('resume', () => manager.resume(socket.id));
	// Lobby chat: 5 messages per 5 s window at most. Reply { ok } or { error: code }.
	let chatTimes = [];
	socket.on('room:chat', (content, callback) => {
		const reply = typeof callback === 'function' ? callback : () => {};
		const now = Date.now();
		chatTimes = chatTimes.filter((time) => now - time < ROOM_CHAT_WINDOW_MS);
		if (chatTimes.length >= ROOM_CHAT_MAX_PER_WINDOW) return reply({ error: 'chat_rate_limited' });
		try {
			manager.chat(socket.id, content);
			chatTimes.push(now);
			reply({ ok: true });
		} catch (err) {
			if (err instanceof RoomError) return reply({ error: err.code });
			console.error(err);
			reply({ error: 'internal' });
		}
	});
	// Lobby invitation by its leader: { userId } -> { ok } or { error: code }. The guest gets
	// 'lobby:invite' { lobby, from: { id, username }, isPrivate } on all their tabs.
	let inviteTimes = [];
	socket.on('room:invite', async (payload, callback) => {
		const reply = typeof callback === 'function' ? callback : () => {};
		try {
			const now = Date.now();
			inviteTimes = inviteTimes.filter((time) => now - time < INVITE_WINDOW_MS);
			if (inviteTimes.length >= INVITE_MAX_PER_WINDOW) return reply({ error: 'invite_rate_limited' });
			const targetId = payload?.userId;
			const me = socket.data.user;
			if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === me.id) return reply({ error: 'invite_invalid' });
			const target = await getPublicProfile(targetId);
			if (!target || target.username.startsWith(DELETED_USERNAME_PREFIX)) return reply({ error: 'invite_invalid' });
			if (await isBlockedBetween(me.id, targetId)) return reply({ error: 'invite_blocked' });
			const invitation = manager.invite(socket.id, targetId);
			inviteTimes.push(now);
			io.to(userRoom(targetId)).emit('lobby:invite', {
				lobby: invitation.room,
				from: { id: me.id, username: me.username },
				isPrivate: invitation.isPrivate,
			});
			reply({ ok: true });
		} catch (err) {
			if (err instanceof RoomError) return reply({ error: err.code });
			console.error('[socket.io] room:invite failed:', err);
			reply({ error: 'internal' });
		}
	});
	let inputCount = 0;
	const resetTimer = setInterval(() => { inputCount = 0; }, 1000);
	socket.on('input', (action) => {
		if (++inputCount > MAX_INPUT_PER_SECONDS) return;
		try {
			manager.input(socket.id, action);
		} catch (err) {
			console.error(err);
		}
	});
	socket.on('disconnect', () => {
		clearInterval(resetTimer);
		// Connection lost (page reloaded, network): in the middle of a multiplayer game, the seat is kept
		// for a while (RoomManager.disconnect); the player takes it back by coming back to the lobby.
		const room = manager.disconnect(socket.id, (expired) => {
			if (!expired.isEmpty) expired.broadcastState();
		});
		if (room && !room.isEmpty) room.broadcastState();
		// Last activity of the player (lastSeenAt, returned with the friends list)
		updateLastSeen(socket.data.user.id).catch((err) => console.error('[socket.io] updateLastSeen failed:', err));
	});
});

// Expired or already used 2FA codes: deleted at startup, then every hour.
const CODE_CLEANUP_MS = 60 * 60 * 1000;
/** Deletes the old 2FA codes (errors are only logged). */
function cleanupTwoFactorCodes() {
	deleteOldTwoFactorCodes().catch((err) => console.error('2FA codes cleanup failed:', err));
}

/** Prepares the database, plans the 2FA code cleanup and starts listening. */
async function startServer() {
	await initDatabase();
	cleanupTwoFactorCodes();
	setInterval(cleanupTwoFactorCodes, CODE_CLEANUP_MS).unref();
	server.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
}

startServer().catch((err) => {
	console.error(err);
	process.exit(1);
});
