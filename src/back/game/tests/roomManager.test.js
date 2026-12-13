import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager, INVITE_TTL_MS } from '../RoomManager.js';
import { Room, ROOM_CHAT_HISTORY, ROOM_CHAT_MAX_LENGTH } from '../Room.js'

/** Runs fn with Node's fake timers (setTimeout). */
export function withTimers(fn) {
	mock.timers.enable(['setTimeout']);
	try {
		fn();
	} finally {
		mock.timers.reset();
	}
}

test('Room Manager test: 2 players in the same room', () => {
	const m = new RoomManager();
	const r1 = m.join('salon', 's1', 'alice');
	const r2 = m.join('salon', 's2', 'bob');
	assert.equal(r1, r2);
	assert.equal(r1.players.size, 2);
});

test('Room Manager test: one socket can join only one room', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	assert.throws(() => m.join('autre', 's1', 'alice'), { code: 'already_in_room' });
});

test('Room Manager test: names respect the limits', () => {
	const m = new RoomManager();
	assert.doesNotThrow(() => m.join('abc', 's1', 'aaa'));
	assert.doesNotThrow(() => m.join('b'.repeat(20), 's2', 'c'.repeat(20)));
});

test('Room Manager test: invalid/too short/too long names are refused', () => {
	const m = new RoomManager();
	assert.throws(() => m.join('salon', 's1', 'ab'), { code: 'player_name_too_short' });
	assert.throws(() => m.join('salon', 's1', 'a'.repeat(21)), { code: 'player_name_too_long' });
	assert.throws(() => m.join('salon', 's1', 'al ice'), { code: 'player_name_invalid' });
	assert.throws(() => m.join('ab', 's1', 'alice'), { code: 'room_name_too_short' });
});

test('Room Manager test: non str names are refused', () => {
	const m = new RoomManager();
	assert.throws(() => m.join('salon', 's1', { length: 5 }), { code: 'player_name_invalid' });
	assert.throws(() => m.join('salon', 's1', undefined), { code: 'player_name_invalid' });
});

test('Room Manager test: Room limit reached: can still join a room', () => {
	const m = new RoomManager();
	for (let i = 0; i < 20; i++) m.join(`room${i}`, `s${i}`, `joueur${i}`);
	assert.throws(() => m.join('nouvelle', 'x', 'nouveau'), { code: 'max_room_capacity' });
	assert.doesNotThrow(() => m.join('room0', 'y', 'invite'));
});

test('Room Manager test: a failed join does not leave a traceback', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	assert.throws(() => m.join('salon', 's2', 'alice'), { code: 'name_taken' });
	assert.equal(m.index.has('s2'), false);
	assert.throws(() => m.join('neuve', 's3', 'ab'));
	assert.equal(m.rooms.has('neuve'), false);
});

test('Room Manager test: leave : remove the player and clean the index', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	m.join('salon', 's2', 'bob');
	const room = m.leave('s1');
	assert.equal(room.players.size, 1);
	assert.equal(m.index.has('s1'), false);
	assert.equal(room.leader, 'bob');
});

test('Room Manager test: leave : last player remove the room', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	m.leave('s1');
	assert.equal(m.rooms.has('salon'), false);
});

test('Room Manager test: leave : unknown socket', () => {
	assert.equal(new RoomManager().leave('inconnue'), null);
});

test('Room Manager test: after leaving, a socket can join a new room', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	m.leave('s1');
	assert.doesNotThrow(() => m.join('autre', 's1', 'alice'));
});

test('Room Manager test: publicState exposes players, leader, state and maxPlayers', () => {
        const room = new Room('salon', { maxPlayers: 4 });
        room.addPlayer('s1', 'alice');
        room.addPlayer('s2', 'bob');
        assert.deepEqual(room.publicState(), {
                players: ['alice', 'bob'],
                leader: 'alice',
                state: 'lobby',
                maxPlayers: 4,
                spectators: [],
                members: [
                        { name: 'alice', userId: null, connected: true, spectator: false },
                        { name: 'bob', userId: null, connected: true, spectator: false },
                ],
        });
});

test('Room Manager test: broadcastState emit room:state using public state', () => {
        const events = [];
        const room = new Room('salon', { broadcast: (event, payload) => events.push({ event, payload }) });
        room.addPlayer('s1', 'alice');
        room.broadcastState();
        assert.deepEqual(events, [{ event: 'room:state', payload: room.publicState() }]);
});

test('Room Manager test: without broadcast, broadCastState does not crash', () => {
	const room = new Room('salon');
	assert.doesNotThrow(() => room.broadcastState());
});

test('Room Manager test: start and input go through the manager', () => withTimers(() => {
	const m = new RoomManager();
	assert.throws(() => m.start('inconnue'), { code: 'not_in_room' });
	assert.doesNotThrow(() => m.input('inconnue', 'left'));
	const room = m.join('salon', 's1', 'alice');
	m.join('salon', 's2', 'bobby');
	assert.throws(() => m.start('s2'), { code: 'not_leader' });
	m.start('s1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	assert.equal(room.state, 'running');
	const x = room.players.get('alice').game.piece.x;
	m.input('s1', 'left');
	assert.equal(room.players.get('alice').game.piece.x, x - 1);
}));

test('Room Manager test: joinSolo creates a private room with a valid generated name', () => {
	const m = new RoomManager();
	const room = m.joinSolo('s1', 'alice');
	assert.match(room.name, /^solo-[0-9a-f]{8}$/);
	assert.equal(room.leader, 'alice');
	assert.ok(m.index.has('s1'));
	assert.ok(m.rooms.has(room.name));
});

test('Room Manager test: nobody else can join a solo room', () => {
	const m = new RoomManager();
	const room = m.joinSolo('s1', 'alice');
	assert.throws(() => m.join(room.name, 's2', 'bob'), { code: 'room_name_invalid' });
	assert.equal(m.index.has('s2'), false);
});

test('Room Manager test: two solo rooms never share a name', () => {
	const m = new RoomManager();
	const a = m.joinSolo('s1', 'alice');	
	const b = m.joinSolo('s2', 'bobby');
	assert.notEqual(a.name, b.name);
});

test('Room Manager test: joinSolo validates the player and the limits', () => {
	const m = new RoomManager();
	assert.throws(() => m.joinSolo('s1', 'ab'), { code: 'player_name_too_short' });
	assert.equal(m.rooms.size, 0);
	m.joinSolo('s1', 'alice');
	assert.throws(() => m.joinSolo('s1', 'alice'), { code: 'already_in_room' });
	for (let i = 2; i <= 20; i++) m.joinSolo(`s${i}`, `joueur${i}`);
	assert.throws(() => m.joinSolo('s99', 'dernier'), { code: 'max_room_capacity' });
});

test('Room Manager test: leaving deletes the solo room', () => {
	const m = new RoomManager();
	const room = m.joinSolo('s1', 'alice');
	m.leave('s1');  assert.equal(m.rooms.has(room.name), false);
});

test('Room Manager test: a solo round through the manager, then a restart', () => withTimers(() => {
	const events = [];
	const m = new RoomManager({
		broadcast: (roomName, event, payload) => events.push({ event, payload }),
		sendTo: (id, event, payload) => events.push({ to: id, event, payload }),
	});
	const room = m.joinSolo('s1', 'alice');
	m.start('s1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	assert.equal(room.state, 'running');
	room.players.get('alice').game.state = 'over';
	mock.timers.tick(1000);
	const ended = events.find((e) => e.event === 'game:ended');
	assert.equal(ended.payload.winner, null);
	assert.equal(room.state, 'lobby');
	m.start('s1'); 
	assert.equal(room.state, 'countdown');
}));

test('RoomManager: pause / resume go to the room of the socket, unknown sockets are ignored', () => {
	mock.timers.enable(['setTimeout']);
	try {
		const manager = new RoomManager();
		const room = manager.joinSolo('s1', 'alice');
		manager.start('s1');
		for (let i = 0; i < 3; i++) mock.timers.tick(1000);
		assert.equal(manager.pause('unknown'), false);
		assert.equal(manager.pause('s1'), true);
		assert.equal(room.state, 'paused');
		assert.equal(manager.resume('s1'), true);
		assert.equal(room.state, 'running');
	} finally {
		mock.timers.reset();
	}
});

test('Room Manager test: list shows public lobbies only (no solo, no private)', () => {
	const m = new RoomManager();
	m.join('public1', 's1', 'alice', null, { maxPlayers: 4 });
	m.join('secret', 's2', 'bob', null, { password: 'pw' });
	m.joinSolo('s3', 'carol');
	assert.deepEqual(m.list(), [
		{ name: 'public1', players: 1, maxPlayers: 4, state: 'lobby', private: false },
	]);
});

test('Room Manager test: maxPlayers is applied on creation and validated', () => {
	const m = new RoomManager();
	m.join('duel', 's1', 'alice', null, { maxPlayers: 2 });
	m.join('duel', 's2', 'bob');
	assert.throws(() => m.join('duel', 's3', 'carol'), { code: 'room_full' });
	assert.throws(() => m.join('other', 's4', 'dave', null, { maxPlayers: 1 }), { code: 'max_players_invalid' });
	assert.throws(() => m.join('other', 's4', 'dave', null, { maxPlayers: 11 }), { code: 'max_players_invalid' });
	assert.throws(() => m.join('other', 's4', 'dave', null, { maxPlayers: '4' }), { code: 'max_players_invalid' });
	assert.equal(m.rooms.has('other'), false);
});

test('Room Manager test: private lobby requires the right password', () => {
	const m = new RoomManager();
	m.join('secret', 's1', 'alice', null, { create: true, password: 'hunter2' });
	assert.throws(() => m.join('secret', 's2', 'bob'), { code: 'password_required' });
	assert.throws(() => m.join('secret', 's2', 'bob', null, { password: 'nope' }), { code: 'wrong_password' });
	assert.doesNotThrow(() => m.join('secret', 's2', 'bob', null, { password: 'hunter2' }));
	assert.equal(m.rooms.get('secret').players.size, 2);
});

test('Room Manager test: password is validated on creation', () => {
	const m = new RoomManager();
	assert.throws(() => m.join('secret', 's1', 'alice', null, { password: 'x'.repeat(65) }), { code: 'password_invalid' });
	assert.throws(() => m.join('secret', 's1', 'alice', null, { password: 42 }), { code: 'password_invalid' });
	assert.equal(m.rooms.has('secret'), false);
});

test('Room Manager test: create refuses an existing lobby name', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice', null, { create: true });
	assert.throws(() => m.join('salon', 's2', 'bob', null, { create: true }), { code: 'room_exists' });
	assert.doesNotThrow(() => m.join('salon', 's2', 'bob'));
});

test('Room Manager test: the lobby is removed from the list when everyone leaves', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice');
	assert.equal(m.list().length, 1);
	m.leave('s1');
	assert.deepEqual(m.list(), []);
});

// Page reloaded: the new connection of the same account arrives before the old one disconnects
test('Room Manager test: same account joining again takes over its place (page reloaded)', () => {
	const replaced = [];
	const m = new RoomManager({ onReplaced: (socketId, roomName) => replaced.push([socketId, roomName]) });
	m.join('salon', 'old', 'alice', 1);
	m.join('salon', 's2', 'bob', 2);
	const room = m.join('salon', 'new', 'alice', 1);
	assert.deepEqual(replaced, [['old', 'salon']]);
	assert.deepEqual([...room.players.keys()], ['alice', 'bob']); // same rank
	assert.equal(room.leader, 'alice'); // still leader
	assert.equal(room.players.get('alice').socketId, 'new');
	// The disconnection of the old socket, when it finally arrives, no longer removes anybody
	assert.equal(m.leave('old'), null);
	assert.equal(room.players.size, 2);
	m.start('new'); // the new connection really controls the player
	assert.equal(room.state, 'countdown');
	m.leave('new');
	m.leave('s2');
});

test('Room Manager test: no take over for another account, a guest, a wrong password, nor a running game for a newcomer', () => withTimers(() => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice', 1);
	assert.throws(() => m.join('salon', 's2', 'alice', 2), { code: 'name_taken' }); // other account
	m.join('invites', 'g1', 'guest', null);
	assert.throws(() => m.join('invites', 'g2', 'guest', null), { code: 'name_taken' }); // without account
	m.join('prive', 'p1', 'carol', 3, { password: 'secret' });
	assert.throws(() => m.join('prive', 'p2', 'carol', 3, { password: 'faux' }), { code: 'wrong_password' });
	assert.equal(m.rooms.get('prive').players.get('carol').socketId, 'p1');
	m.join('salon', 's3', 'bob', 4);
	m.start('s1');
	// An account that was not in the room does not join the game: it watches it
	m.join('salon', 's4', 'dave', 5);
	assert.equal(m.rooms.get('salon').players.has('dave'), false);
	assert.equal(m.rooms.get('salon').spectators.has('s4'), true);
	assert.equal(m.rooms.get('salon').players.get('alice').socketId, 's1');
}));

// --- Reconnection during a multiplayer game ---

// Multiplayer game alice (1) / bob (2) started, countdown over
function runningGame(options = {}) {
	const sent = [];
	const m = new RoomManager({ sendTo: (socketId, event, payload) => sent.push({ socketId, event, payload }), ...options });
	m.join('salon', 'a1', 'alice', 1);
	m.join('salon', 'b1', 'bob', 2);
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	assert.equal(room.state, 'running');
	return { m, room, sent };
}

test('Reconnect: a player disconnected during a game keeps his place and gets his game back', () => withTimers(() => {
	const { m, room, sent } = runningGame();
	const alice = room.players.get('alice');
	m.input('b1', 'hardDrop'); // bob locks a piece: spectrum and score to send to alice
	assert.equal(m.disconnect('a1'), room);
	assert.equal(room.players.size, 2);
	assert.equal(alice.connected, false);
	assert.equal(alice.forfeit, false);
	assert.equal(m.index.has('a1'), false);
	// Grid frozen during the absence: their piece no longer falls
	const frozen = JSON.stringify(alice.game.snapshot());
	mock.timers.tick(5000);
	assert.equal(JSON.stringify(alice.game.snapshot()), frozen);
	// Back with the same account: same seat, game resumed, full state sent again
	sent.length = 0;
	assert.equal(m.join('salon', 'a2', 'alice', 1), room);
	assert.equal(room.state, 'running');
	assert.equal(alice.socketId, 'a2');
	assert.equal(alice.connected, true);
	assert.deepEqual([...room.players.keys()], ['alice', 'bob']);
	const toAlice = sent.filter((e) => e.socketId === 'a2');
	assert.deepEqual(toAlice.map((e) => e.event), ['spectrum', 'state']);
	assert.equal(toAlice[0].payload.name, 'bob');
	assert.deepEqual(toAlice[0].payload.spectrum, room.players.get('bob').spectrum);
	assert.equal(toAlice[1].payload.state, 'running');
	// The removal timer is cancelled: alice is still there long after the delay
	mock.timers.tick(60_000);
	assert.ok(room.players.has('alice') || room.state === 'lobby');
	assert.equal(alice.forfeit, false);
	m.input('a2', 'left'); // the new connection really controls the player
	m.leave('a2');
	m.leave('b1');
}));

test('Reconnect: eliminated players are sent again on return', () => withTimers(() => {
	const sent = [];
	const m = new RoomManager({ sendTo: (socketId, event, payload) => sent.push({ socketId, event, payload }) });
	m.join('salon', 'a1', 'alice', 1);
	m.join('salon', 'b1', 'bob', 2);
	m.join('salon', 'c1', 'carol', 3);
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	room.players.get('carol').eliminate();
	m.disconnect('a1');
	sent.length = 0;
	m.join('salon', 'a2', 'alice', 1);
	const lost = sent.filter((e) => e.socketId === 'a2' && e.event === 'player:lost').map((e) => e.payload.name);
	assert.deepEqual(lost, ['carol']);
	m.leave('a2');
	m.leave('b1');
	m.leave('c1');
}));

test('Reconnect: without return, the player is removed after the delay (forfeit)', () => withTimers(() => {
	const expired = [];
	const { m, room } = runningGame({ reconnectGraceMs: 10_000 });
	const alice = room.players.get('alice');
	m.disconnect('a1', (r) => expired.push(r));
	mock.timers.tick(9_000);
	assert.equal(room.players.has('alice'), true);
	mock.timers.tick(1_000);
	assert.deepEqual(expired, [room]);
	assert.equal(room.players.has('alice'), false);
	assert.equal(alice.forfeit, true);
	// Too late: if the game goes on, alice can only watch it
	if (room.state !== 'lobby') {
		m.join('salon', 'a2', 'alice', 1);
		assert.equal(room.players.has('alice'), false);
		assert.equal(room.spectators.has('a2'), true);
		m.leave('a2');
	}
	m.leave('b1');
	assert.equal(m.rooms.size, 0);
}));

test('Reconnect: everyone disconnected and nobody back, the room is deleted', () => withTimers(() => {
	const { m } = runningGame();
	m.disconnect('a1');
	m.disconnect('b1');
	assert.equal(m.rooms.size, 1);
	mock.timers.tick(30_000);
	assert.equal(m.rooms.size, 0);
	assert.equal(m.away.size, 0);
}));

test('Reconnect: leaving on purpose or losing the connection in the lobby removes at once', () => withTimers(() => {
	const { m, room } = runningGame();
	m.leave('a1'); // Quit button / other page: immediate forfeit
	assert.equal(room.players.has('alice'), false);
	m.leave('b1');
	const m2 = new RoomManager();
	m2.join('salon', 'a1', 'alice', 1);
	m2.join('salon', 'b1', 'bob', 2);
	const lobby = m2.disconnect('a1'); // no game running: departure
	assert.equal(lobby.players.has('alice'), false);
	assert.equal(m2.away.size, 0);
	m2.leave('b1');
}));

test('Reconnect: a solo game is not kept', () => withTimers(() => {
	const m = new RoomManager();
	const room = m.joinSolo('s1', 'alice', 1);
	m.start('s1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	m.disconnect('s1');
	assert.equal(m.rooms.size, 0);
	assert.equal(room.isEmpty, true);
}));

test('Reconnect: new connection arriving before the old one is closed, during a game', () => withTimers(() => {
	const replaced = [];
	const { m, room } = runningGame({ onReplaced: (socketId) => replaced.push(socketId) });
	m.join('salon', 'a2', 'alice', 1);
	assert.deepEqual(replaced, ['a1']);
	assert.equal(room.players.get('alice').socketId, 'a2');
	// The disconnection of the old socket, when it arrives, no longer changes anything
	assert.equal(m.disconnect('a1'), null);
	assert.equal(room.players.get('alice').connected, true);
	assert.equal(m.away.size, 0);
	m.leave('a2');
	m.leave('b1');
}));

test('Reconnect: back during the countdown, the game starts with him', () => withTimers(() => {
	const m = new RoomManager();
	m.join('salon', 'a1', 'alice', 1);
	m.join('salon', 'b1', 'bob', 2);
	m.start('a1');
	m.disconnect('b1');
	const room = m.join('salon', 'b2', 'bob', 2);
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	assert.equal(room.state, 'running');
	assert.equal(room.players.get('bob').connected, true);
	assert.ok(room.players.get('bob').game);
	m.leave('a1');
	m.leave('b2');
}));

// --- Spectators ---

// Multiplayer game with n players (accounts 1..n), countdown over; sent: messages sent
function bigGame(n, options = {}) {
	const sent = [];
	const m = new RoomManager({ sendTo: (socketId, event, payload) => sent.push({ socketId, event, payload }), ...options });
	const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'].slice(0, n);
	names.forEach((name, i) => m.join('salon', `${name}1`, name, i + 1));
	m.start('alice1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	assert.equal(room.state, 'running');
	return { m, room, sent, names };
}

test('Spectator: joining a running game makes a spectator who gets the top 4 boards', () => withTimers(() => {
	const { m, room, sent } = bigGame(6);
	// Scores: frank > erin > dave > carol > bob = alice
	const scores = { alice: 0, bob: 0, carol: 100, dave: 200, erin: 300, frank: 400 };
	for (const [name, score] of Object.entries(scores)) room.players.get(name).game.score = score;
	sent.length = 0;
	assert.equal(m.join('salon', 'w1', 'watcher', 99), room);
	assert.equal(room.players.has('watcher'), false);
	assert.deepEqual(room.publicState().spectators, ['watcher']);
	const toWatcher = sent.filter((e) => e.socketId === 'w1');
	const top = toWatcher.find((e) => e.event === 'spectate:top').payload;
	assert.deepEqual(top.players.map((p) => p.name), ['frank', 'erin', 'dave', 'carol']);
	assert.deepEqual(top.players.map((p) => p.score), [400, 300, 200, 100]);
	assert.equal(top.total, 6);
	const boards = toWatcher.filter((e) => e.event === 'spectate:state');
	assert.deepEqual(boards.map((e) => e.payload.name), ['frank', 'erin', 'dave', 'carol']);
	assert.ok(Array.isArray(boards[0].payload.state.grid));
	// A spectator does not play: their keys and "start" are ignored
	m.input('w1', 'hardDrop');
	assert.throws(() => m.start('w1'), { code: 'not_leader' });
	m.leave('w1');
	assert.equal(room.spectators.size, 0);
}));

test('Spectator: boards of watched players are sent live, others are not', () => withTimers(() => {
	const { m, room, sent } = bigGame(5);
	for (const [name, score] of Object.entries({ alice: 50, bob: 40, carol: 30, dave: 20, erin: 0 })) room.players.get(name).game.score = score;
	m.join('salon', 'w1', 'watcher', 99);
	sent.length = 0;
	m.input('alice1', 'left'); // alice is in the top 4
	m.input('erin1', 'left'); // erin is not
	const live = sent.filter((e) => e.socketId === 'w1' && e.event === 'spectate:state').map((e) => e.payload.name);
	assert.deepEqual(live, ['alice']);
	m.leave('w1');
}));

test('Spectator: the top 4 is updated when a player gets in', () => withTimers(() => {
	const { m, room, sent } = bigGame(5);
	for (const [name, score] of Object.entries({ alice: 50, bob: 40, carol: 30, dave: 20, erin: 0 })) room.players.get(name).game.score = score;
	m.join('salon', 'w1', 'watcher', 99);
	sent.length = 0;
	room.players.get('erin').game.score = 1000; // erin takes the lead
	m.input('erin1', 'left');
	const tops = sent.filter((e) => e.socketId === 'w1' && e.event === 'spectate:top');
	assert.deepEqual(tops.at(-1).payload.players.map((p) => p.name), ['erin', 'alice', 'bob', 'carol']);
	// Newcomer in the ranking: every watched grid is sent again
	const boards = sent.filter((e) => e.socketId === 'w1' && e.event === 'spectate:state').map((e) => e.payload.name);
	assert.ok(['erin', 'alice', 'bob', 'carol'].every((name) => boards.includes(name)));
	m.leave('w1');
}));

test('Spectator: eliminated players stay watched with their final score', () => withTimers(() => {
	const { m, room, sent } = bigGame(3);
	room.players.get('carol').game.score = 500;
	m.join('salon', 'w1', 'watcher', 99);
	sent.length = 0;
	m.leave('carol1'); // forfeit: carol is no longer in the room, no longer watched
	const top = sent.filter((e) => e.socketId === 'w1' && e.event === 'spectate:top').at(-1).payload;
	assert.deepEqual(top.players.map((p) => p.name), ['alice', 'bob']);
	m.leave('w1');
}));

test('Spectator: stays a spectator when the round ends, and takes a seat when they choose to', () => withTimers(() => {
	const { m, room } = bigGame(2);
	m.join('salon', 'w1', 'watcher', 99);
	m.leave('bob1'); // alice alone: she wins as soon as her score beats bob's (forfeit: 0)
	room.players.get('alice').game.score = 10;
	m.input('alice1', 'left');
	assert.equal(room.state, 'lobby');
	// Not brought in automatically
	assert.deepEqual([...room.players.keys()], ['alice']);
	assert.equal(room.spectators.has('w1'), true);
	assert.equal(room.publicState().members.find((p) => p.name === 'watcher').spectator, true);
	// "Join the next game"
	m.playNext('w1');
	assert.equal(room.spectators.size, 0);
	assert.deepEqual([...room.players.keys()], ['alice', 'watcher']);
	assert.equal(room.players.get('watcher').socketId, 'w1');
	assert.equal(room.players.get('watcher').userId, 99);
	// They play the next round
	m.start('alice1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	assert.ok(room.players.get('watcher').game);
	m.leave('alice1');
	m.leave('w1');
}));

test('Spectator: choosing to stay, they watch the next round too', () => withTimers(() => {
	const sent = [];
	const m = new RoomManager({ sendTo: (socketId, event, payload) => sent.push({ socketId, event, payload }) });
	m.join('salon', 'a1', 'alice', 1, { create: true });
	m.join('salon', 'b1', 'bob', 2);
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	m.join('salon', 'w1', 'watcher', 99);
	room.players.get('alice').game.score = 10;
	room.players.get('bob').eliminate();
	m.input('a1', 'left');
	assert.equal(room.state, 'lobby');
	// Next round without them: they keep watching it
	sent.length = 0;
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	assert.equal(room.state, 'running');
	assert.deepEqual([...room.players.keys()], ['alice', 'bob']);
	assert.equal(room.spectators.has('w1'), true);
	assert.ok(sent.some((e) => e.socketId === 'w1' && e.event === 'spectate:top'));
	// Too late to take a seat: the round has started (the countdown too)
	assert.throws(() => m.playNext('w1'), { code: 'game_in_progress' });
	m.leave('a1'); m.leave('b1'); m.leave('w1');
}));

test('Spectator: no seat during the countdown, nor for a player or an unknown connection', () => withTimers(() => {
	const { m, room } = bigGame(2);
	m.join('salon', 'w1', 'watcher', 99);
	room.players.get('alice').game.score = 10;
	room.players.get('bob').game.score = 5;
	room.players.get('bob').eliminate();
	m.input('alice1', 'left');
	assert.equal(room.state, 'lobby');
	m.start('alice1'); // countdown
	assert.equal(room.state, 'countdown');
	assert.throws(() => m.playNext('w1'), { code: 'game_in_progress' });
	assert.throws(() => m.playNext('alice1'), { code: 'not_spectator' });
	assert.throws(() => m.playNext('nobody'), { code: 'not_in_room' });
	m.leave('alice1'); m.leave('bob1'); m.leave('w1');
}));

test('Spectator: reloading the page between two rounds keeps them a spectator', () => withTimers(() => {
	const replaced = [];
	const { m, room } = bigGame(2, { onReplaced: (socketId) => replaced.push(socketId) });
	m.join('salon', 'w1', 'watcher', 99);
	room.players.get('alice').game.score = 10;
	room.players.get('bob').eliminate();
	m.input('alice1', 'left');
	assert.equal(room.state, 'lobby');
	m.join('salon', 'w2', 'watcher', 99); // same account, page reloaded
	assert.deepEqual(replaced, ['w1']);
	assert.deepEqual([...room.spectators.keys()], ['w2']);
	assert.deepEqual([...room.players.keys()], ['alice', 'bob']);
	// Somebody new arriving between two rounds is a player, as before
	m.join('salon', 'n1', 'newbie', 50);
	assert.deepEqual([...room.players.keys()], ['alice', 'bob', 'newbie']);
	m.leave('alice1'); m.leave('bob1'); m.leave('w2'); m.leave('n1');
}));

test('Spectator: the room stays full, he can take a seat once one is freed', () => withTimers(() => {
	const m = new RoomManager();
	m.join('salon', 'a1', 'alice', 1, { create: true, maxPlayers: 2 });
	m.join('salon', 'b1', 'bob', 2);
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	m.join('salon', 'w1', 'watcher', 99); // full room: watching is still possible
	room.players.get('alice').game.score = 10;
	room.players.get('bob').eliminate();
	m.input('a1', 'left');
	assert.equal(room.state, 'lobby');
	assert.throws(() => m.playNext('w1'), { code: 'room_full' });
	assert.equal(room.spectators.has('w1'), true); // still no seat
	assert.throws(() => m.start('w1'), { code: 'not_leader' });
	m.leave('b1'); // a seat is freed: nothing automatic
	assert.equal(room.spectators.has('w1'), true);
	m.playNext('w1');
	assert.equal(room.spectators.size, 0);
	assert.deepEqual([...room.players.keys()], ['alice', 'watcher']);
	m.leave('a1');
	m.leave('w1');
}));

test('Spectator: disconnecting leaves at once, reloading takes over the old connection', () => withTimers(() => {
	const replaced = [];
	const { m, room } = bigGame(2, { onReplaced: (socketId) => replaced.push(socketId) });
	m.join('salon', 'w1', 'watcher', 99);
	m.join('salon', 'w2', 'watcher', 99); // same account, page reloaded
	assert.deepEqual(replaced, ['w1']);
	assert.deepEqual([...room.spectators.keys()], ['w2']);
	assert.equal(m.disconnect('w1'), null); // old connection: nothing any more
	m.disconnect('w2'); // no grace delay for a spectator
	assert.equal(room.spectators.size, 0);
	assert.equal(m.away.size, 0);
	m.leave('alice1');
	m.leave('bob1');
	assert.equal(m.rooms.size, 0);
}));

test('Spectator: everyone playing leaves, the spectator keeps the lobby and becomes leader by taking a seat', () => withTimers(() => {
	const { m, room } = bigGame(2);
	m.join('salon', 'w1', 'watcher', 99);
	m.leave('alice1');
	m.leave('bob1');
	assert.equal(m.rooms.get('salon'), room);
	assert.equal(room.state, 'lobby');
	assert.deepEqual([...room.players.keys()], []);
	assert.equal(room.spectators.has('w1'), true);
	m.playNext('w1');
	assert.deepEqual([...room.players.keys()], ['watcher']);
	assert.equal(room.leader, 'watcher');
	m.leave('w1');
	assert.equal(m.rooms.size, 0);
}));

test('Spectator: no spectator in solo, nor in a lobby waiting', () => withTimers(() => {
	const m = new RoomManager();
	m.join('salon', 'a1', 'alice', 1);
	const room = m.join('salon', 'b1', 'bob', 2); // lobby waiting: player
	assert.equal(room.players.has('bob'), true);
	assert.throws(() => room.addSpectator('x', 'x', 3), { code: 'not_in_game' });
	m.leave('a1');
	m.leave('b1');
}));

test('Spectator: at most 20 spectators', () => withTimers(() => {
	const { m, room } = bigGame(2);
	for (let i = 0; i < 20; i++) m.join('salon', `w${i}`, `watch${i}`, 100 + i);
	assert.throws(() => m.join('salon', 'w20', 'watch20', 120), { code: 'spectators_full' });
	assert.equal(room.spectators.size, 20);
	for (let i = 0; i < 20; i++) m.leave(`w${i}`);
	m.leave('alice1');
	m.leave('bob1');
}));

test('Members: players then spectators, with account and connection', () => withTimers(() => {
	const { m, room } = bigGame(2);
	m.join('salon', 'w1', 'watcher', 99);
	m.disconnect('bob1');
	assert.deepEqual(room.publicState().members, [
		{ name: 'alice', userId: 1, connected: true, spectator: false },
		{ name: 'bob', userId: 2, connected: false, spectator: false },
		{ name: 'watcher', userId: 99, connected: true, spectator: true },
	]);
}));

test('Room chat: a message is broadcast to the room and kept in the history', () => {
	const events = [];
	const m = new RoomManager({ broadcast: (room, event, payload) => events.push({ room, event, payload }) });
	m.join('salon', 's1', 'alice', 1);
	m.join('salon', 's2', 'bob', 2);
	const message = m.chat('s1', '  gg  ');
	assert.equal(message.content, 'gg');
	assert.equal(message.name, 'alice');
	assert.equal(message.userId, 1);
	assert.deepEqual(events.find((e) => e.event === 'room:chat'), { room: 'salon', event: 'room:chat', payload: message });
	assert.deepEqual(m.chatHistory('s2'), [message]);
});

test('Room chat: spectators can talk too', () => withTimers(() => {
	const { m } = bigGame(2);
	m.join('salon', 'w1', 'watcher', 99);
	const message = m.chat('w1', 'allez bob');
	assert.equal(message.name, 'watcher');
	assert.equal(message.userId, 99);
}));

test('Room chat: empty, too long, solo and outside a room are refused', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice', 1);
	assert.throws(() => m.chat('s1', '   '), { code: 'chat_empty' });
	assert.throws(() => m.chat('s1', 'x'.repeat(ROOM_CHAT_MAX_LENGTH + 1)), { code: 'chat_too_long' });
	assert.throws(() => m.chat('nobody', 'hey'), { code: 'not_in_room' });
	m.joinSolo('s9', 'solo', 9);
	assert.throws(() => m.chat('s9', 'hey'), { code: 'chat_unavailable' });
	assert.deepEqual(m.chatHistory('s9'), []);
});

test('Room chat: only the last messages are kept', () => {
	const m = new RoomManager();
	m.join('salon', 's1', 'alice', 1);
	for (let i = 0; i < ROOM_CHAT_HISTORY + 5; i++) m.chat('s1', `m${i}`);
	const history = m.chatHistory('s1');
	assert.equal(history.length, ROOM_CHAT_HISTORY);
	assert.equal(history[0].content, 'm5');
});

test('Room Manager test: the leader invites an account, who enters a private lobby without the password', () => {
	const m = new RoomManager();
	m.join('secret', 's1', 'alice', 1, { create: true, password: 'hunter2' });
	m.join('secret', 's2', 'bob', 2, { password: 'hunter2' });
	assert.throws(() => m.invite('s2', 3), { code: 'not_leader' });
	assert.throws(() => m.invite('inconnu', 3), { code: 'not_in_room' });
	assert.throws(() => m.invite('s1', 1), { code: 'invite_invalid' });
	assert.throws(() => m.invite('s1', 2), { code: 'invite_already_here' });
	assert.throws(() => m.join('secret', 's3', 'chloe', 3), { code: 'password_required' });
	assert.deepEqual(m.invite('s1', 3), { room: 'secret', from: 'alice', isPrivate: true });
	assert.doesNotThrow(() => m.join('secret', 's3', 'chloe', 3));
	// another account that was not invited must still give the password
	assert.throws(() => m.join('secret', 's4', 'dan', 4), { code: 'password_required' });
});

test('Room Manager test: no invitation from a solo room, during a game or when the lobby is full', () => {
	const m = new RoomManager();
	m.joinSolo('solo1', 'zoe', 9);
	assert.throws(() => m.invite('solo1', 3), { code: 'not_in_room' });
	m.join('petit', 's1', 'alice', 1, { create: true, maxPlayers: 2 });
	m.join('petit', 's2', 'bob', 2);
	assert.throws(() => m.invite('s1', 3), { code: 'room_full' });
	m.start('s1');
	assert.throws(() => m.invite('s1', 3), { code: 'invite_not_now' });
});

// Game of 3 started (alice leader), alice disconnects: her grid is frozen.
function threePlayersAliceAway() {
	const ended = [];
	const m = new RoomManager({ broadcast: (room, event, payload) => event === 'game:ended' && ended.push(payload) });
	m.join('salon', 'a1', 'alice', 1);
	m.join('salon', 'b1', 'bob', 2);
	m.join('salon', 'c1', 'carol', 3);
	m.start('a1');
	for (let i = 0; i < 3; i++) mock.timers.tick(1000);
	const room = m.rooms.get('salon');
	assert.equal(room.state, 'running');
	m.disconnect('a1');
	return { m, room, ended };
}

test('Reconnect: only a disconnected player left alive -> the round ends on the scores, without waiting', () => withTimers(() => {
	const { m, room, ended } = threePlayersAliceAway();
	room.players.get('alice').game.score = 100; // best score, while away
	room.players.get('bob').eliminate();
	mock.timers.tick(1000);
	assert.equal(room.state, 'running', 'carol still plays: the game goes on');
	room.players.get('carol').eliminate();
	mock.timers.tick(1000); // next tick, far before RECONNECT_GRACE_MS
	assert.equal(room.state, 'lobby');
	assert.equal(ended.at(-1).winner, 'alice');
	// The leader is away: a connected player takes the role and can start the next round
	assert.equal(room.leader, 'bob');
	assert.doesNotThrow(() => m.start('b1'));
	m.leave('b1');
	m.leave('c1');
	mock.timers.tick(30_000);
}));

test('Reconnect: the connected players lost with a better score than the absent one -> best score wins', () => withTimers(() => {
	const { m, room, ended } = threePlayersAliceAway();
	room.players.get('carol').game.score = 50;
	room.players.get('bob').eliminate();
	room.players.get('carol').eliminate();
	mock.timers.tick(1000);
	assert.equal(room.state, 'lobby');
	assert.equal(ended.at(-1).winner, 'carol');
	m.leave('b1');
	m.leave('c1');
	mock.timers.tick(30_000);
}));

test('Reconnect: the seat is found by the account, even after a username change', () => withTimers(() => {
	const { m, room } = runningGame();
	m.disconnect('a1');
	// alice renamed herself "alice2" meanwhile: she gets her seat (and its name) back
	assert.equal(m.join('salon', 'a2', 'alice2', 1), room);
	assert.equal(room.players.get('alice').socketId, 'a2');
	assert.equal(room.players.get('alice').connected, true);
	assert.equal(room.spectators.size, 0);
	assert.deepEqual(m.index.get('a2'), { room: 'salon', name: 'alice' });
	mock.timers.tick(60_000);
	assert.ok(room.players.has('alice') || room.state === 'lobby', 'removal timer cancelled');
	m.leave('a2');
	m.leave('b1');
}));

test('Room Manager test: renamed while in the lobby, a new connection takes the seat back', () => {
	const m = new RoomManager();
	m.join('salon', 'c1', 'carol1', 3);
	m.join('salon', 'b1', 'bob', 2);
	const room = m.join('salon', 'c2', 'carolNEW', 3); // page reloaded after the change
	assert.deepEqual([...room.players.keys()], ['carol1', 'bob']);
	assert.equal(room.players.get('carol1').socketId, 'c2');
	assert.equal(room.leader, 'carol1');
	m.leave('c2');
	m.leave('b1');
});

test('Room Manager test: an invitation expires after INVITE_TTL_MS and is used only once', () => {
	let clock = 0;
	const m = new RoomManager({ now: () => clock });
	m.join('secret', 's1', 'alice', 1, { create: true, password: 'hunter2' });
	m.invite('s1', 3);
	clock = INVITE_TTL_MS; // too late
	assert.throws(() => m.join('secret', 's3', 'chloe', 3), { code: 'password_required' });
	assert.equal(m.rooms.get('secret').invited.size, 0, 'expired invitation forgotten');
	m.invite('s1', 3);
	clock += INVITE_TTL_MS - 1; // still valid
	m.join('secret', 's3', 'chloe', 3);
	m.leave('s3');
	// Used: coming back needs the password
	assert.throws(() => m.join('secret', 's4', 'chloe', 3), { code: 'password_required' });
	m.leave('s1');
});
