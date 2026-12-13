import { Room, RoomError } from './Room.js'
import { randomBytes } from 'node:crypto'

/** Function that does nothing (default callbacks). */
const noop = () => {};
const MAX_LENGTH = 20;
const MIN_LENGTH = 3;
const MAX_ROOMS = 20;
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const MIN_PLAYERS_LIMIT = 2;
const MAX_PLAYERS_LIMIT = 10;
const MAX_PASSWORD_LENGTH = 64;
// Player disconnected in the middle of a multiplayer game: their seat is kept this long
// (page reloaded, network cut), then they are removed (forfeit).
export const RECONNECT_GRACE_MS = 30_000;
// Lobby invitation: valid this long (same delay as the notification in the front, components.jsx)
export const INVITE_TTL_MS = 10 * 60_000;

/** Checks a room or player name (3 to 20 characters [A-Za-z0-9_-]); throws otherwise. */
function validateName(value, kind) {
	if (typeof value !== 'string') throw new RoomError(`${kind}_name_invalid`);
	if (value.length < MIN_LENGTH) throw new RoomError(`${kind}_name_too_short`);
	if (value.length > MAX_LENGTH) throw new RoomError(`${kind}_name_too_long`);
	if (!NAME_PATTERN.test(value)) throw new RoomError(`${kind}_name_invalid`);
}

/** Room options from the requested number of seats (2 to 10); throws if it is invalid. */
function roomOptions(maxPlayers) {
	if (maxPlayers === undefined || maxPlayers === null) return {};
	if (!Number.isInteger(maxPlayers) || maxPlayers < MIN_PLAYERS_LIMIT || maxPlayers > MAX_PLAYERS_LIMIT) {
		throw new RoomError('max_players_invalid');
	}
	return { maxPlayers };
}

/** Checks a lobby password (string of 64 characters at most); throws otherwise. */
function validatePassword(password) {
	if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
		throw new RoomError('password_invalid');
	}
	return password;
}

/** Every room of the server, and the index socketId -> { room, name } to find a player's room. */
export class RoomManager {
	// onFinished(roomName, { mode, startedAt, results }): end of a game (see Room)
	// onReplaced(oldSocketId, roomName): a player's seat moved to their new connection
	// reconnectGraceMs: delay to come back into a game after a disconnection
	// now: clock of the invitations (replaced in the tests)
	// onSoloScore(player): score of a solo game changed (achievements)
	constructor({ broadcast = noop, sendTo = noop, onFinished = noop, onReplaced = noop, onSoloScore = noop, reconnectGraceMs = RECONNECT_GRACE_MS, now = Date.now } = {}) {
		this.now = now;
		this.rooms = new Map();
		this.index = new Map();
		this.emitters = { broadcast, sendTo, onFinished, onReplaced, onSoloScore };
		this.reconnectGraceMs = reconnectGraceMs;
		this.away = new Map(); // "room\0player" -> removal timer of the disconnected players
	}

	/** Key of a disconnected player in the `away` timers. */
	#awayKey(roomName, name) {
		return `${roomName}\0${name}`;
	}

	/** Cancels the removal timer of a disconnected player (they came back or left). */
	#cancelAway(roomName, name) {
		const key = this.#awayKey(roomName, name);
		clearTimeout(this.away.get(key));
		this.away.delete(key);
	}

	// socketId: leaving connection (a spectator is found by their connection)
	#remove(roomName, name, socketId = null) {
		const room = this.rooms.get(roomName);
		if (!room) return null;
		if (socketId !== null && room.removeSpectator(socketId)) {
			if (room.isEmpty) this.rooms.delete(roomName);
			return room;
		}
		this.#cancelAway(roomName, name);
		room.removePlayer(name);
		if (room.isEmpty) this.rooms.delete(roomName);
		return room;
	}

	/** Creates a room with these options and registers it. */
	#createRoom(roomName, options = {}) {
		return new Room(roomName, {
			broadcast: (event, payload) => this.emitters.broadcast(roomName, event, payload),
			sendTo: this.emitters.sendTo,
			onFinished: (result) => this.emitters.onFinished(roomName, result),
			...options,
		});
	}

	// userId: player's account, or null (not logged in: the game is not saved for them)
	// options:
	//   create     : true to create the lobby (room_exists error if it already exists)
	//   maxPlayers : seats of the created lobby (2 to 10, 10 by default)
	//   password   : password of the created lobby (private lobby), or to join a private lobby
	join(roomName, socketId, playerName, userId = null, options = {}) {
		const room = this.#join(roomName, socketId, playerName, userId, options);
		// Invitation used: entering again later (after leaving) asks for the password
		if (userId != null) room.invited.delete(userId);
		return room;
	}

	#join(roomName, socketId, playerName, userId, options) {
		if (this.index.has(socketId)) throw new RoomError('already_in_room');
		validateName(playerName, 'player');
		validateName(roomName, 'room');
		if (roomName.startsWith('solo-')) throw new RoomError('room_name_invalid');
		const { create = false, maxPlayers, password } = options ?? {};
		let room = this.rooms.get(roomName);
		const isNew = !room;
		if (isNew) {
			if (this.rooms.size >= MAX_ROOMS) throw new RoomError('max_room_capacity');
			room = this.#createRoom(roomName, roomOptions(maxPlayers));
			if (password !== undefined && password !== null && password !== '') {
				room.setPassword(validatePassword(password));
			}
		} else {
			if (create) throw new RoomError('room_exists');
			// Invited by the leader: gets in without the password
			if (room.isPrivate && !room.isInvited(userId, this.now())) {
				if (typeof password !== 'string' || password === '') throw new RoomError('password_required');
				if (!room.checkPassword(password)) throw new RoomError('wrong_password');
			}
			// Same account already in the room (page reloaded, network cut): they take their seat back,
			// and their game if they had one running
			// The seat is found by the account: the player may have changed their username since
			// (they keep the name of their seat until they leave the room).
			const seatName = room.playerNameOf(userId) ?? playerName;
			const oldSocketId = room.takeOver(socketId, seatName, userId);
			if (oldSocketId !== null) {
				this.#cancelAway(roomName, seatName);
				if (this.index.get(oldSocketId)?.room === roomName) {
					this.index.delete(oldSocketId);
					this.emitters.onReplaced(oldSocketId, roomName);
				}
				this.index.set(socketId, { room: roomName, name: seatName });
				room.resync(seatName);
				return room;
			}
			// Multiplayer game already started: they watch it (and stay a spectator until they take
			// a seat). A spectator coming back (page reloaded) between two rounds keeps watching.
			const wasWatching = room.isMulti && room.isSpectator(userId);
			if (room.isMulti && (room.state !== 'lobby' || wasWatching)) {
				const oldSpectator = room.takeOverSpectator(userId);
				if (oldSpectator !== null) {
					this.index.delete(oldSpectator);
					this.emitters.onReplaced(oldSpectator, roomName);
				}
				room.addSpectator(socketId, playerName, userId, { stillWatching: wasWatching });
				this.index.set(socketId, { room: roomName, name: playerName });
				return room;
			}
		}
		room.addPlayer(socketId, playerName, userId);
		if (isNew) this.rooms.set(roomName, room);
		this.index.set(socketId, {room: roomName, name: playerName });
		return room;
	}

	// Public lobbies (neither solo nor private) for the lobby page
	list() {
		return [...this.rooms.values()]
			.filter((room) => !room.name.startsWith('solo-') && !room.isPrivate)
			.map((room) => room.summary());
	}

	/** Creates a one-seat solo room (solo-<8 hex characters>) and puts the player in it. */
	joinSolo(socketId, playerName, userId = null) {
		if (this.index.has(socketId)) throw new RoomError('already_in_room');
		validateName(playerName, 'player');
		if (this.rooms.size >= MAX_ROOMS) throw new RoomError('max_room_capacity');
		let roomName;
		do {
			roomName = `solo-${randomBytes(4).toString('hex')}`;
		} while (this.rooms.has(roomName));
		const room = this.#createRoom(roomName, { maxPlayers: 1, onSoloScore: (player) => this.emitters.onSoloScore(player) });
		room.addPlayer(socketId, playerName, userId);
		this.rooms.set(roomName, room);
		this.index.set(socketId, { room: roomName, name: playerName });
		return room;
	}

	// Voluntary departure (Quit button, other page): removed right away
	leave(socketId) {
		const entry = this.index.get(socketId);
		if (!entry) return null;
		this.index.delete(socketId);
		return this.#remove(entry.room, entry.name, socketId);
	}

	// Connection lost. During a multiplayer game (countdown included), the player keeps their
	// seat reconnectGraceMs: they take it back by joining the room with the same account (join).
	// Otherwise (lobby, solo), this is a departure. onExpired(room): called if the player is removed
	// for not coming back.
	disconnect(socketId, onExpired = noop) {
		const entry = this.index.get(socketId);
		if (!entry) return null;
		const room = this.rooms.get(entry.room);
		const player = room?.players.get(entry.name);
		// Spectator, lobby, solo or guest: immediate departure
		if (!room?.isMulti || room.state === 'lobby' || player?.socketId !== socketId || player.userId == null) {
			return this.leave(socketId);
		}
		const { room: roomName, name } = entry;
		this.index.delete(socketId);
		room.disconnectPlayer(name);
		this.#cancelAway(roomName, name);
		const timer = setTimeout(() => {
			this.away.delete(this.#awayKey(roomName, name));
			const current = this.rooms.get(roomName);
			// Came back in the meantime (new connection): nothing to do
			if (current !== room || current.players.get(name)?.connected !== false) return;
			this.#remove(roomName, name);
			onExpired(room);
		}, this.reconnectGraceMs);
		timer.unref?.();
		this.away.set(this.#awayKey(roomName, name), timer);
		return room;
	}

	/** Starts the game of the socket's room (leader only). */
	start (socketId) {
		const entry = this.index.get(socketId);
		if (!entry) throw new RoomError('not_in_room');
		const room = this.rooms.get(entry.room);
		if (!room) throw new RoomError('not_in_room');
		room.start(entry.name);
	}
	
	// A spectator of the socket takes a seat for the next round (only while the lobby waits).
	// Their name in the room does not change.
	playNext(socketId) {
		const entry = this.index.get(socketId);
		if (!entry) throw new RoomError('not_in_room');
		const room = this.rooms.get(entry.room);
		if (!room) throw new RoomError('not_in_room');
		room.promoteSpectator(socketId);
		return room;
	}

	/** Pauses the socket's solo game. */
	pause(socketId) {
		const entry = this.index.get(socketId);
		return entry ? (this.rooms.get(entry.room)?.pause(entry.name) ?? false) : false;
	}

	/** Resumes the socket's solo game. */
	resume(socketId) {
		const entry = this.index.get(socketId);
		return entry ? (this.rooms.get(entry.room)?.resume(entry.name) ?? false) : false;
	}

	// Message in the lobby chat, from a player or a spectator of the room
	chat(socketId, content) {
		const entry = this.index.get(socketId);
		if (!entry) throw new RoomError('not_in_room');
		const room = this.rooms.get(entry.room);
		if (!room) throw new RoomError('not_in_room');
		const userId = room.players.get(entry.name)?.userId ?? room.spectators.get(socketId)?.userId ?? null;
		return room.addChatMessage(entry.name, userId, content);
	}

	// Invitation by the lobby leader (multiplayer, before the game or between two rounds) of an
	// account that is not already in the room. The guest can join a private lobby without the password.
	// Returns { room, from, isPrivate } to notify the guest.
	invite(socketId, targetUserId) {
		const entry = this.index.get(socketId);
		const room = entry && this.rooms.get(entry.room);
		if (!room || !room.isMulti) throw new RoomError('not_in_room');
		if (room.leader !== entry.name || !room.players.has(entry.name)) throw new RoomError('not_leader');
		if (room.state !== 'lobby') throw new RoomError('invite_not_now');
		const me = room.players.get(entry.name).userId;
		if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 || targetUserId === me) throw new RoomError('invite_invalid');
		if (room.hasUser(targetUserId)) throw new RoomError('invite_already_here');
		if (room.players.size >= room.maxPlayers) throw new RoomError('room_full');
		room.invite(targetUserId, this.now() + INVITE_TTL_MS);
		return { room: room.name, from: entry.name, isPrivate: room.isPrivate };
	}

	// Messages already sent in the lobby chat (when arriving in the room)
	chatHistory(socketId) {
		const entry = this.index.get(socketId);
		const room = entry && this.rooms.get(entry.room);
		return room?.isMulti ? [...room.chat] : [];
	}

	/** Passes a player's key to their room. */
	input(socketId, action) {
		const entry = this.index.get(socketId);
		if (!entry) return;
		this.rooms.get(entry.room)?.input(entry.name, action);
	}
}
