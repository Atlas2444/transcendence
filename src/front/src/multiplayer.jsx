import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { io } from "socket.io-client";
import { GameTetris } from "./components";
import Bouton from "./buttons.jsx";
import { useI18n } from "./i18n";
import { useSettings } from "./useSettings";
import { formatScore } from "./formatScore.js";
import { convertirEtatServeur } from "./pieceIds.js";
import { useAudioJeu } from "./useAudioJeu.js";
import { AnimLignes, useAnimLignes } from "./animLignes.jsx";
import RappelTouches from "./rappelTouches.jsx";
import { BarreOutils, BoutonOutil } from "./barreOutils.jsx";
import { actionsParTouche, touchesDepuisReglages } from "./keybindings.js";
import PieceSuivante from "./pieceSuivante.jsx";
import { lienProfil } from "./playerProfile.jsx";
import { ChatLobby, JoueursLobby } from "./lobbyChat.jsx";
import { adressePublique } from "./adressePublique.js";
import { Badge, Page } from "./ui.jsx";

const ROWS = 20;
const COLS = 10;
const PENALTY_ID = 8;
const SPECTRE_ID = 9; // opponents' columns (PIECE_PAR_ID, components.jsx)

// Garbage sent after a move, like penaltyToSend (back/game/board.js): each cleared line
// first sends back one garbage line; the combo (remaining - 1) only counts the remaining lines.
function malusEnvoyes(lignes, renvoyes) {
	const reste = lignes - renvoyes;
	return renvoyes + (reste >= 2 ? reste - 1 : 0);
}


// Errors that prevent entering the lobby (returned by "join"): we are not in the room.
const JOIN_ERRORS = new Set([
	"room_full",
	"game_in_progress",
	"name_taken",
	"already_in_room",
	"replaced", // this lobby was joined from another tab (same account)
	"room_name_invalid",
	"room_name_too_short",
	"room_name_too_long",
	"player_name_invalid",
	"player_name_too_short",
	"player_name_too_long",
	"max_room_capacity",
	"room_exists",
	"max_players_invalid",
	"password_invalid",
	"spectators_full",
]);

// Private lobby: the server asks for a password (form, then a new try)
const PASSWORD_ERRORS = new Set(["password_required", "wrong_password"]);

// The server only sends the opponents' "spectrum" (height of each column) and their
// number of garbage lines (always at the bottom): we draw a grid filled from the bottom,
// garbage in grey (like in your own grid), the rest in another colour.
function grilleDepuisSpectre({ heights, penalty } = {}) {
	const hauteurs = Array.isArray(heights) ? heights : [];
	const malus = Math.min(Math.max(Number(penalty) || 0, 0), ROWS);
	return Array.from({ length: ROWS }, (_, r) =>
		Array.from({ length: COLS }, (_, c) => {
			if ((Number(hauteurs[c]) || 0) < ROWS - r) return 0;
			return r >= ROWS - malus ? PENALTY_ID : SPECTRE_ID;
		})
	);
}

/** True if the element is a text field (the game keys are then ignored). */
function estChampSaisie(target) {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
	);
}

// Width of the main grid: depends ONLY on the available height (never reduced to
// leave room for the modules). Must stay identical to the CSS computation of the "myBoard" section.
function largeurGrille(viewportW, viewportH) {
	const v = viewportW >= 640 ? 190 : 140;
	return Math.min(900, Math.max(150, (viewportH - v) / 2 + 20));
}

// Width of the main grid in CSS (same computation as largeurGrille, capped to the width
// of the screen): --largeur-jeu variable, used by the modules on narrow screens.
const LARGEUR_JEU_CSS = "min(900px, max(150px, calc((100dvh - var(--v)) / 2 + 20px)), calc(100vw - 1rem))";

// Narrow screen (270 to 466 px wide), modules under the grid: they take exactly the
// width of the game (instead of 24rem, wider than the grid).
const MODULES_LARGEUR_JEU =
	"[@media(min-width:270px)_and_(max-width:466px)]:max-w-[var(--largeur-jeu)] [@media(min-width:270px)_and_(max-width:466px)]:w-[var(--largeur-jeu)]";

// Minimum width of a module column before the modules are moved
const MIN_COLONNE_MODULES = 176;

// Choice of the layout according to the space left by the grid:
// "three": modules on both sides; "two": a single column of modules on the left;
// "stack": modules under the grid (the page scrolls).
// el: the game area (callback ref). It does not exist while watching as a spectator:
// measuring starts when it appears (spectator who became a player at the end of the round).
function useDispositionMulti(el) {
	const [layout, setLayout] = useState("three");
	useEffect(() => {
		if (!el) return undefined;
		/** Picks the layout from the width left next to the grid. */
		const update = () => {
			const gap = window.innerWidth >= 640 ? 16 : 8;
			const reste = el.clientWidth - largeurGrille(window.innerWidth, window.innerHeight);
			if (reste >= 2 * (MIN_COLONNE_MODULES + gap)) setLayout("three");
			else if (reste >= MIN_COLONNE_MODULES + gap) setLayout("two");
			else setLayout("stack");
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(el);
		window.addEventListener("resize", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", update);
		};
	}, [el]);
	return layout;
}

const DISPOSITIONS = {
	three: {
		gridTemplateColumns: "minmax(0,1fr) auto minmax(0,1fr)",
		gridTemplateRows: "auto minmax(0,1fr) auto",
		gridTemplateAreas: "'next grid info' 'opp grid info' 'chat grid info'",
	},
	two: {
		gridTemplateColumns: "minmax(0,1fr) auto",
		gridTemplateRows: "auto minmax(0,auto) minmax(0,1fr) auto",
		gridTemplateAreas: "'next grid' 'info grid' 'opp grid' 'chat grid'",
	},
	stack: {
		gridTemplateColumns: "minmax(0,1fr)",
		gridTemplateRows: "auto auto auto auto auto",
		gridTemplateAreas: "'next' 'grid' 'info' 'opp' 'chat'",
	},
};

/** Multiplayer lobby page: lobby, game and spectator view of the room /lobby/:lobbyId. */
export default function Multiplayer() {
	const { lobbyId } = useParams();
	const navigate = useNavigate();
	const location = useLocation();
	const { t } = useI18n();
	const { settings, updateSetting } = useSettings();

	// Options to enter the lobby: creation (from the lobby page) and password.
	// Kept in a ref for the reconnections; "create" is forgotten once the lobby is created.
	const joinOptionsRef = useRef(null);
	if (joinOptionsRef.current === null || joinOptionsRef.current.lobbyId !== lobbyId) {
		const state = location.state ?? {};
		joinOptionsRef.current = {
			lobbyId,
			create: state.create === true,
			maxPlayers: state.create === true ? state.maxPlayers : undefined,
			password: typeof state.password === "string" ? state.password : undefined,
		};
	}
	// The options are copied into the ref: they are removed right away from the browser
	// history (the password does not stay there, even if joining fails). Reloading the page
	// therefore joins the lobby without creating it again, and asks again for the password of a private lobby.
	useEffect(() => {
		if (location.state) navigate(".", { replace: true, state: null });
	}, [location.state, navigate]);
	const [attempt, setAttempt] = useState(0); // restarts the connection after the password is typed
	const [passwordPrompt, setPasswordPrompt] = useState(null); // null | "required" | "wrong"
	const [enteredPassword, setEnteredPassword] = useState("");

	const socketRef = useRef(null);
	const [username, setUsername] = useState("");
	const [connectionState, setConnectionState] = useState("connecting");
	const [joinError, setJoinError] = useState("");
	const [actionError, setActionError] = useState("");
	const [room, setRoom] = useState(null); // { players, leader, state }
	const [serverState, setServerState] = useState(null); // my game (Game.snapshot)
	const [chatMessages, setChatMessages] = useState([]); // lobby chat (lobbyChat.jsx)
	const [spectra, setSpectra] = useState({}); // name -> { heights (column heights), penalty (garbage lines) }
	const [liveScores, setLiveScores] = useState({}); // name -> score during the round
	const [lost, setLost] = useState([]); // players eliminated during the round
	const [countdown, setCountdown] = useState(null);
	const [result, setResult] = useState(null); // { winner, scores } of the last round
	// Spectator (arrived during a game): ranking of the watched players and their grids
	const [spectateTop, setSpectateTop] = useState(null); // { players: [{ name, score, alive, userId }], total }
	const [spectateStates, setSpectateStates] = useState({}); // name -> grid (Game.snapshot)
	// Spectator between two rounds: "Join the next game" (request in progress, refusal code) or
	// "Stay a spectator" (panel hidden until the next break between two rounds)
	const [prendrePlace, setPrendrePlace] = useState({ enCours: false, erreur: null });
	const [resteSpectateur, setResteSpectateur] = useState(false);
	// A new round starts: "Stay a spectator" only held for the previous break, the panel comes back
	// at the end of this round
	const etatSalle = room?.state;
	useEffect(() => {
		if (etatSalle === "lobby") return;
		setResteSpectateur(false);
		setPrendrePlace({ enCours: false, erreur: null });
	}, [etatSalle]);
	const [startPending, setStartPending] = useState(false);
	const [layoutEl, setLayoutEl] = useState(null);
	const layout = useDispositionMulti(layoutEl);
	const empile = layout === "stack";
	const [linkCopied, setLinkCopied] = useState(false); // visual feedback after copying the link
	const linkCopiedTimerRef = useRef(null);
	// Public address asked on arrival: on click, the copy happens without waiting (the
	// clipboard requires it to happen right after the player's gesture).
	useEffect(() => {
		adressePublique();
	}, []);
	useEffect(() => () => clearTimeout(linkCopiedTimerRef.current), []);

	// Connection to the game server and entering the room "lobbyId"
	useEffect(() => {
		let active = true;
		let socket;

		/** Clears everything about the current round. */
		const resetRound = () => {
			setServerState(null);
			setSpectra({});
			setLiveScores({});
			setLost([]);
			setResult(null);
			setSpectateTop(null);
			setSpectateStates({});
		};

		/** Checks the session, opens the game socket and joins the lobby. */
		const connect = async () => {
			try {
				const response = await fetch("/api/auth/me");
				if (!response.ok) throw new Error("profile_unavailable");
				const data = await response.json();
				const name = data.user?.username;
				if (typeof name !== "string" || !name) throw new Error("profile_unavailable");
				if (!active) return;

				setUsername(name);
				socket = io({ autoConnect: false });
				socketRef.current = socket;

				socket.on("connect", () => {
					// (Re)connection: the server removed us from the room, we join it again.
					setCountdown(null);
					setStartPending(false);
					setJoinError("");
					setActionError("");
					resetRound();
					setConnectionState("joining");
					const { create, maxPlayers, password } = joinOptionsRef.current;
					socket.emit("join", { room: lobbyId, name, create, maxPlayers, password });
				});
				socket.on("room:state", (nextRoom) => {
					// Joined: a reconnection will have to join the lobby, not create it again.
					if (joinOptionsRef.current.create) {
						joinOptionsRef.current.create = false;
						joinOptionsRef.current.maxPlayers = undefined;
					}
					setPasswordPrompt(null);
					// Back to the lobby (end of round, or countdown cancelled for lack of players)
					if (nextRoom?.state === "lobby") setCountdown(null);
					setRoom(nextRoom);
					setConnectionState("connected");
				});
				// Lobby chat: history when entering the room, then each new message
				socket.on("room:chat:history", (history) => setChatMessages(Array.isArray(history) ? history : []));
				socket.on("room:chat", (message) =>
					setChatMessages((previous) => [...previous.slice(-99), message])
				);
				socket.on("countdown", ({ seconds }) => {
					setStartPending(false);
					setActionError("");
					setCountdown(seconds);
					audio.play("countdown");
				});
				socket.on("game:started", () => {
					audio.play("go");
					setCountdown(null);
					resetRound();
				});
				socket.on("state", (nextState) => setServerState(nextState));
				socket.on("spectate:top", (top) => setSpectateTop(top));
				socket.on("spectate:state", ({ name: player, state } = {}) => {
					if (typeof player === "string") setSpectateStates((previous) => ({ ...previous, [player]: state }));
				});
				socket.on("spectrum", ({ name: player, spectrum, penalty, score }) => {
					setSpectra((previous) => ({ ...previous, [player]: { heights: spectrum, penalty } }));
					if (typeof score === "number") setLiveScores((previous) => ({ ...previous, [player]: score }));
				});
				socket.on("player:lost", ({ name: player }) => {
					setLost((previous) => (previous.includes(player) ? previous : [...previous, player]));
				});
				socket.on("game:ended", (ended) => {
					setCountdown(null);
					setResult(ended);
				});
				socket.on("room:error", ({ code } = {}) => {
					const errorCode = code || "internal";
					setStartPending(false);
					if (PASSWORD_ERRORS.has(errorCode)) {
						setPasswordPrompt(errorCode === "wrong_password" ? "wrong" : "required");
						setConnectionState("password");
						socket.disconnect();
					} else if (JOIN_ERRORS.has(errorCode)) {
						setJoinError(errorCode);
						setConnectionState("error");
						socket.disconnect();
					} else {
						setActionError(errorCode);
					}
				});
				socket.on("connect_error", () => {
					if (!active) return;
					setJoinError("connection");
					setConnectionState("error");
				});
				socket.on("disconnect", () => {
					if (active) {
						setConnectionState((state) =>
							state === "error" || state === "password" ? state : "disconnected"
						);
					}
				});
				socket.connect();
			} catch {
				if (active) {
					setJoinError("profile_unavailable");
					setConnectionState("error");
				}
			}
		};

		connect();
		return () => {
			active = false;
			socket?.emit("leave");
			socket?.disconnect();
			socketRef.current = null;
		};
		// location.state and navigate are only read on connection (see joinOptionsRef);
		// audio (useAudioJeu, declared further down) never changes: not in the dependencies
		// (listing it here, before its declaration, would crash the render).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [lobbyId, attempt]);

	const imLost = lost.includes(username);
	const playing = serverState?.state === "running" && !imLost && !result;

	// Music and sound effects (like in solo): the music plays during my game
	const audio = useAudioJeu({
		etat: serverState,
		musiqueActive: playing && connectionState === "connected",
		settings,
	});

	// Keyboard: only during my game. Player's keys (Settings), without pause:
	// the server refuses it in multiplayer.
	const actionsClavier = useMemo(() => actionsParTouche(settings.keybindings), [settings.keybindings]);
	useEffect(() => {
		if (!playing) return undefined;
		/** Sends the action of the pressed key to the server. */
		const handleKeyDown = (event) => {
			if (estChampSaisie(event.target)) return;
			const action = actionsClavier[event.code];
			if (!action) return;
			event.preventDefault();
			audio.unlock();
			// Locks and lines are played when the server confirms them (useAudioJeu)
			audio.action(action);
			socketRef.current?.emit("input", action);
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [playing, audio, actionsClavier]);

	const ownState = useMemo(() => convertirEtatServeur(serverState), [serverState]);

	// Garbage received: the server counts the garbage lines that fell on the grid (penaltyIn). When this
	// total goes up, the grid is animated (see .malus-* in index.css). Visible garbage lines are not
	// counted: the player sends some back to the opponents by completing lines.
	const lignesMalus = serverState?.penaltyIn ?? 0;
	const lignesMalusPrecRef = useRef(0);
	const [malusAnim, setMalusAnim] = useState(null); // { id, n }: restarts the animation on each garbage
	const malusTimerRef = useRef(null);
	const grilleRef = useRef(null);
	useEffect(() => {
		const recues = lignesMalus - lignesMalusPrecRef.current;
		lignesMalusPrecRef.current = lignesMalus;
		if (recues <= 0) return;
		setMalusAnim({ id: Date.now(), n: recues });
		if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			grilleRef.current?.animate(
				[
					{ transform: "translate(0, 0)" },
					{ transform: "translate(-6px, 2px)" },
					{ transform: "translate(5px, -3px)" },
					{ transform: "translate(-4px, 3px)" },
					{ transform: "translate(3px, -1px)" },
					{ transform: "translate(-2px, 1px)" },
					{ transform: "translate(0, 0)" },
				],
				{ duration: 400, easing: "ease-out" }
			);
		}
		clearTimeout(malusTimerRef.current);
		malusTimerRef.current = setTimeout(() => setMalusAnim(null), 1200);
	}, [lignesMalus]);
	useEffect(() => () => clearTimeout(malusTimerRef.current), []);

	// Several lines cleared at once: shake + animated layer (animLignes.jsx)
	const animLignes = useAnimLignes(serverState, grilleRef);
	const isLeader = Boolean(username) && room?.leader === username;
	const players = room?.players ?? [];
	const opponents = players.filter((name) => name !== username);
	/** Final score of a player in the last round. */
	const scoreOf = (name) => result?.scores?.find((entry) => entry.name === name)?.score;
	// The winner is the one with the best score: best opponents' score during the round
	const scoreToBeat = opponents.reduce((best, name) => Math.max(best, liveScores[name] ?? 0), 0);
	const roundRunning = room?.state === "running" && !result;
	// Game modules (opponents, next piece, score): not shown while waiting in
	// the lobby, shown as soon as the game starts (countdown included). After a round,
	// they stay shown to display the results, until the next one starts.
	const modulesActifs = Boolean(room) && (room.state !== "lobby" || Boolean(result));
	// Chat and member list: only in the lobby (before the game and between two rounds),
	// removed from the countdown on and during the game so as not to distract the players
	const chatVisible = room?.state === "lobby";

	// Lobby chat: sent through the lobby connection; reply { ok } or { error }
	const envoyerChat = (contenu, callback) => {
		const socket = socketRef.current;
		if (!socket?.connected) return callback({ error: "internal" });
		socket.emit("room:chat", contenu, callback);
	};

	// Invitation of a player by the leader: reply { ok } or { error }
	const inviterJoueur = (userId, callback) => {
		const socket = socketRef.current;
		if (!socket?.connected) return callback({ error: "internal" });
		socket.emit("room:invite", { userId }, callback);
	};

	/** Asks the server to start the game (leader). */
	const startGame = () => {
		audio.unlock();
		setStartPending(true);
		setActionError("");
		socketRef.current?.emit("start");
	};

	/** Leaves the room and goes back to the lobby list. */
	const leave = () => navigate("/lobby");

	/** Translated message of a room error code. */
	const errorText = (code) => {
		const key = `roomErr_${code}`;
		const translated = t(key);
		return translated === key ? `${t("gameConnectionError")} (${code})` : translated;
	};

	let statusLabel = t("waiting");
	if (connectionState === "connecting" || connectionState === "joining") statusLabel = t("connecting");
	else if (connectionState === "disconnected") statusLabel = t("disconnected");
	else if (room?.state === "running" || room?.state === "countdown") statusLabel = t("inProgress");
	else if (result) statusLabel = t("gameFinished");

	// What is shown over my grid
	const overlayButtonClass = "min-h-11 px-5 py-2 font-mono text-sm font-bold uppercase";
	/** Start button for the leader, waiting message for the others. */
	const startButton = (label) =>
		isLeader ? (
			// Multiplayer game: 2 players minimum (the server refuses too: not_enough_players)
			<Bouton type="button" variant="green" onClick={startGame} disabled={startPending || players.length < 2} className={overlayButtonClass}>
				{label}
			</Bouton>
		) : (
			<span className="font-mono text-sm font-bold text-white">
				{t("waitingLeader").replace("{name}", room?.leader ?? "…")}
			</span>
		);

	// Ranking of the last round: players of the round still in the lobby (those who left
	// are removed), winner first then decreasing score. Those who did not play the round
	// (spectators who came in at the end, newcomers) are not in it.
	const classementManche = result
		? players
				.filter((name) => result.scores?.some((entry) => entry.name === name))
				.map((name) => ({
					name,
					score: scoreOf(name) ?? (name === username ? ownState?.score : undefined) ?? 0,
					userId: result.scores?.find((entry) => entry.name === name)?.userId ?? null,
				}))
				.sort(
					(a, b) =>
						(b.name === result.winner) - (a.name === result.winner) ||
						b.score - a.score ||
						a.name.localeCompare(b.name)
				)
		: [];
	// 5 rows at most: the top 5, or the top 4 then the user (with their real rank)
	// at the very bottom if they are further down the ranking
	const MAX_LIGNES_CLASSEMENT = 5;
	const monRang = classementManche.findIndex((entry) => entry.name === username);
	const lignesClassement = classementManche.map((entry, index) => ({ ...entry, rank: index + 1 }));
	const classementAffiche =
		monRang < MAX_LIGNES_CLASSEMENT
			? lignesClassement.slice(0, MAX_LIGNES_CLASSEMENT)
			: [...lignesClassement.slice(0, MAX_LIGNES_CLASSEMENT - 1), lignesClassement[monRang]];

	let overlay = null;
	if (connectionState !== "connected" || !room) {
		overlay = <span className="font-mono text-sm font-bold text-white">{statusLabel}</span>;
	} else if (countdown !== null) {
		overlay = (
			<span className="font-mono text-6xl font-extrabold text-white" aria-live="assertive">
				{countdown}
			</span>
		);
	} else if (result) {
		const won = result.winner && result.winner === username;
		overlay = (
			<>
				<Badge taille="px-3 py-1.5" className="flex max-w-[92%] flex-col items-center text-sm" aria-live="polite">
					{won ? (
						t("youWin")
					) : result.winner ? (
						// Winner's name on its own line, above "wins the game!"
						<>
							<span className="max-w-full truncate text-base sm:text-lg" title={result.winner}>
								{result.winner}
							</span>
							<span>{t("winsTheGame")}</span>
						</>
					) : (
						t("gameFinished")
					)}
				</Badge>
				{/* Mini ranking of the round: players still present, winner first then by score */}
				<ol
					aria-label={t("roundRanking")}
					className="flex w-[min(92%,18rem)] flex-col divide-y divide-white/20 border-2 border-[var(--btn-green-bg)] bg-black/60 font-mono text-xs text-white sm:text-sm"
				>
					{classementAffiche.map((entry, index) => (
						<li
							key={entry.name}
							value={entry.rank}
							className={`grid grid-cols-[1.5em_3ch_minmax(0,1fr)_auto] items-center gap-x-1.5 px-2 py-1 ${
								entry.name === username ? "bg-[var(--btn-green-bg)]/40 font-bold" : ""
							} ${
								// Non-consecutive rank (user brought to the bottom): visible separation
								index > 0 && entry.rank !== classementAffiche[index - 1].rank + 1
									? "!border-t-2 border-dashed !border-white/60"
									: ""
							}`}
						>
							{/* Winner's crown left of their rank (empty column for the others) */}
							<span className="text-center" aria-label={entry.name === result.winner ? t("victory") : undefined}>
								{entry.name === result.winner ? "👑" : ""}
							</span>
							<span className="text-right opacity-75">{entry.rank}</span>
							{/* Username: link to the player's profile (plain text for a guest without an account) */}
							{entry.userId ? (
								<Link
									to={lienProfil(entry.userId)}
									title={entry.name}
									className="pointer-events-auto truncate text-left underline-offset-2 hover:text-[var(--btn-green-light)] hover:underline focus-visible:underline"
								>
									{entry.name}
								</Link>
							) : (
								<span className="truncate text-left" title={entry.name}>
									{entry.name}
								</span>
							)}
							{/* Highlighted score: aligned, big and coloured digits (gold for the winner,
							    green for the others), retro drop shadow */}
							<span
								className={`text-right text-sm font-black tabular-nums tracking-wide [text-shadow:2px_2px_0_#000] sm:text-base ${
									entry.name === result.winner ? "text-yellow-300" : "text-[var(--btn-green-light)]"
								}`}
							>
								{formatScore(entry.score)}
							</span>
						</li>
					))}
				</ol>
				{startButton(t("playAgain"))}
			</>
		);
	} else if (imLost) {
		// The score designates the winner: the round can go on after my elimination
		overlay = (
			<>
				<Badge taille="px-3 py-1.5" className="text-sm">{t("eliminated")}</Badge>
				<span className="font-mono text-sm font-bold text-white">
					{t("score")} : {formatScore(ownState?.score ?? 0)}
				</span>
				<span className="font-mono text-xs text-white opacity-80">{t("waitingRoundEnd")}</span>
			</>
		);
	} else if (room.state === "lobby") {
		overlay = (
			<>
				{opponents.length === 0 && (
					<span className="font-mono text-xs text-white opacity-80">{t("waitingOpponents")}</span>
				)}
				{startButton(t("startGame"))}
			</>
		);
	}

	if (passwordPrompt) {
		return (
			<Page largeur="min(96%,700px)" marges="mx-auto px-4 py-8" className="flex-1 justify-center">
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (!enteredPassword) return;
						joinOptionsRef.current.password = enteredPassword;
						setPasswordPrompt(null);
						setConnectionState("connecting");
						setAttempt((value) => value + 1);
					}}
					className="retro-box mx-auto flex w-full flex-col gap-4 p-5 sm:p-6"
				>
					<h1 className="font-mono text-xl font-bold uppercase">
						{t("privateLobby")} • {lobbyId}
					</h1>
					<label htmlFor="private-lobby-password" className="text-sm font-bold">
						{t("password")}
					</label>
					<input
						id="private-lobby-password"
						type="password"
						value={enteredPassword}
						onChange={(event) => setEnteredPassword(event.target.value)}
						maxLength={64}
						className="retro-input min-h-11 px-3"
						autoFocus
						required
					/>
					{passwordPrompt === "wrong" && (
						<p role="alert" className="text-sm font-bold text-red-600">{t("incorrectPassword")}</p>
					)}
					<div className="flex gap-2">
						<Bouton type="submit" variant="green" className="flex-1 px-4 py-2">
							{t("join")}
						</Bouton>
						<Bouton type="button" onClick={leave} className="flex-1 px-4 py-2">
							{t("leaveLobby")}
						</Bouton>
					</div>
				</form>
			</Page>
		);
	}

	if (joinError) {
		return (
			<Page largeur="min(96%,700px)" marges="mx-auto px-4 py-8" className="flex-1 justify-center">
				<section className="retro-box mx-auto flex w-full flex-col gap-4 p-5 sm:p-6">
					<h1 className="font-mono text-xl font-bold uppercase">{t("matchLobby")}</h1>
					<p role="alert" className="font-mono text-sm font-bold text-red-600">
						{errorText(joinError)}
					</p>
					<Bouton type="button" onClick={leave} className="px-4 py-2">
						{t("leaveLobby")}
					</Bouton>
				</section>
			</Page>
		);
	}

	// Small buttons and badges (like in solo): top right, or in the info column
	// on very small screens. compact: icon only (the label stays in the tooltip).
	// Tool buttons: same display (symbol + name, grey background, green border, see .retro-btn-tool
	// in index.css); hover colour specific to each one. In compact mode (phone): symbol only.
	const gridToggle = (compact) => (
		<BoutonOutil
			symbol="▦"
			label={t("grid")}
			compact={compact}
			aria-pressed={settings.showGrid}
			title={t("showGrid")}
			onClick={() => updateSetting("showGrid", !settings.showGrid)}
		/>
	);
	// Ghost piece: transparent preview of where the piece will fall ("ghostPiece" setting)
	const ghostToggle = (compact) => (
		<BoutonOutil
			symbol="⬚"
			label={t("ghost")}
			compact={compact}
			aria-pressed={settings.ghostPiece}
			title={t("showGhost")}
			onClick={() => updateSetting("ghostPiece", !settings.ghostPiece)}
		/>
	);
	// Sound: mutes / restores all the sound ("muted" setting, shared with the Settings page)
	const soundToggle = (compact) => (
		<BoutonOutil
			symbol={settings.muted ? "🔇" : "🔊"}
			label={settings.muted ? t("muted") : t("soundActive")}
			compact={compact}
			aria-pressed={!settings.muted}
			title={settings.muted ? t("muted") : t("soundActive")}
			onClick={() => {
				if (settings.muted) audio.unlock(); // player's gesture: allows audio (Safari / iOS)
				updateSetting("muted", !settings.muted);
			}}
		/>
	);
	/** Quit button. */
	const leaveButton = (compact) => (
		<BoutonOutil symbol="⏏" label={t("leave")} compact={compact} hover="red" title={t("leave")} onClick={leave} />
	);
	// Copies the lobby link to the clipboard (falls back to execCommand outside a secure context)
	const copyLobbyLink = async () => {
		const url = `${await adressePublique()}/lobby/${encodeURIComponent(lobbyId)}`;
		try {
			if (navigator.clipboard && window.isSecureContext) {
				await navigator.clipboard.writeText(url);
			} else {
				const textarea = document.createElement("textarea");
				textarea.value = url;
				textarea.setAttribute("readonly", "");
				textarea.style.position = "fixed";
				textarea.style.opacity = "0";
				document.body.appendChild(textarea);
				textarea.select();
				const ok = document.execCommand("copy");
				textarea.remove();
				if (!ok) throw new Error("copy failed");
			}
			setLinkCopied(true);
			clearTimeout(linkCopiedTimerRef.current);
			linkCopiedTimerRef.current = setTimeout(() => setLinkCopied(false), 1500);
		} catch {
			window.prompt(t("copyLobbyLink"), url);
		}
	};
	/** Button showing the lobby name; a click copies its link. */
	const lobbyBadge = (compact) => (
		<BoutonOutil
			symbol={linkCopied ? "✓" : "🔗"}
			label={linkCopied ? t("linkCopied") : lobbyId}
			compact={compact}
			onClick={copyLobbyLink}
			title={linkCopied ? t("linkCopied") : `${lobbyId} — ${t("copyLobbyLink")}`}
			aria-label={`${lobbyId} — ${t("copyLobbyLink")}`}
		/>
	);

	// Tool buttons grouped in a box: Grid, Sound, lobby name, Quit
	const boutonsOutils = (compact) => (
		<>
			{gridToggle(compact)}
			{ghostToggle(compact)}
			{soundToggle(compact)}
			{lobbyBadge(compact)}
			{leaveButton(compact)}
		</>
	);
	const barreOutils = (
		// Stuck to the grid: against its left edge in the right column ("three"),
		// against its right edge in the left column ("two"), centred under the grid ("stack").
		// Icons only if the names do not fit (BarreOutils, shared with solo).
		<BarreOutils
			boutons={boutonsOutils}
			alignement={layout === "three" ? "start" : layout === "two" ? "end" : "center"}
		/>
	);

	/** Spectator: takes a seat for the next round (the server answers through the acknowledgement). */
	const rejoindreProchainePartie = () => {
		const socket = socketRef.current;
		if (!socket || prendrePlace.enCours) return;
		setPrendrePlace({ enCours: true, erreur: null });
		socket.timeout(5000).emit("room:play", (err, reply) => {
			// Success: room:state makes us a player, the page switches to the lobby by itself
			if (!err && reply?.ok) return setPrendrePlace({ enCours: false, erreur: null });
			setPrendrePlace({ enCours: false, erreur: err ? "internal" : reply?.error ?? "internal" });
		});
	};

	// Spectator: arrived during a game. We watch the best players, and stay a spectator
	// between two rounds until we choose to take a seat (panel in the middle of the screen).
	const isSpectator = connectionState === "connected" && Boolean(room) && Boolean(username) && !players.includes(username);
	if (isSpectator) {
		const watched = spectateTop?.players ?? [];
		const salleRemplie = players.length >= (room.maxPlayers ?? Infinity);
		const entreDeuxManches = room.state === "lobby";
		return (
			<Page largeur={null} marges="mx-auto px-2 py-2 sm:px-4 sm:py-3" className="w-full max-w-[1800px] flex-1 gap-2 sm:gap-3">
				<header className="retro-box flex flex-wrap items-center justify-between gap-2 p-2 sm:p-3">
					<div className="flex min-w-0 flex-col gap-0.5">
						<h1 className="truncate font-mono text-sm font-bold uppercase sm:text-base">
							<span aria-hidden="true">👁 </span>
							{t("spectating")} • {lobbyId}
						</h1>
						<p className="font-mono text-xs opacity-80" aria-live="polite">
							{!entreDeuxManches ? t("spectatorHint") : salleRemplie ? t("spectatorFullHint") : t("spectatorBetweenHint")}
						</p>
						{entreDeuxManches && resteSpectateur && (
							<button
								type="button"
								onClick={() => setResteSpectateur(false)}
								className="self-start font-mono text-xs font-bold underline underline-offset-2"
							>
								{t("spectatorJoinNext")}
							</button>
						)}
					</div>
					<BarreOutils boutons={boutonsOutils} alignement="end" className="min-w-0 flex-1" />
				</header>

				{countdown !== null ? (
					<p className="retro-box flex flex-1 items-center justify-center font-mono text-6xl font-extrabold" aria-live="assertive">
						{countdown}
					</p>
				) : watched.length === 0 ? (
					<p className="retro-box p-4 text-center font-mono text-sm">
						{room.state === "lobby" ? t("waitingLeader").replace("{name}", room.leader ?? "…") : t("connecting")}
					</p>
				) : (
					<section aria-label={t("spectatorTop")} className="flex flex-col gap-2">
						<h2 className="text-center font-mono text-xs font-bold uppercase tracking-wider opacity-80">
							{t("spectatorTop")
								.replace("{n}", String(watched.length))
								.replace("{total}", String(spectateTop?.total ?? watched.length))}
						</h2>
						{/* 4 grids at most, centred, side by side if there is room (at least 2 per row).
						    Width of each grid limited by the screen height: it fits entirely. */}
						<ol className="flex flex-wrap justify-center gap-2 sm:gap-4">
							{watched.map((player, index) => (
								<li
									key={player.name}
									className="retro-box flex w-[calc(50%-0.5rem)] min-w-[9rem] max-w-[calc((100dvh-300px)/2)] flex-col gap-1 p-1.5 sm:p-2"
								>
									<div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 font-mono text-xs font-bold sm:text-sm">
										<span className="opacity-75">#{index + 1}</span>
										{player.userId ? (
											<Link
												to={lienProfil(player.userId)}
												title={player.name}
												className="truncate underline-offset-2 hover:underline focus-visible:underline"
											>
												{room.leader === player.name && "★ "}
												{player.name}
											</Link>
										) : (
											<span className="truncate" title={player.name}>
												{player.name}
											</span>
										)}
										<span className="font-black tabular-nums text-[var(--text-accent)]">
											{formatScore(player.score)}
										</span>
									</div>
									<GameTetris
										playerName={player.name}
										gameState={convertirEtatServeur(spectateStates[player.name])}
										showHeader={false}
										showGridLines={settings.showGrid}
										overlay={
											player.alive ? null : (
												<Badge taille="px-2 py-1" className="whitespace-nowrap text-xs sm:text-sm">GAME OVER</Badge>
											)
										}
										overlayClassName="gap-2 p-1"
									/>
								</li>
							))}
						</ol>
					</section>
				)}

				{/* Members of the room and lobby chat (spectators can write) */}
				<div className="grid gap-2 sm:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] sm:gap-3">
					<JoueursLobby room={room} username={username} lost={lost} t={t} />
					<ChatLobby onSend={envoyerChat} messages={chatMessages} username={username} t={t} className="h-64" />
				</div>

				{/* Between two rounds (until the leader starts the countdown): panel in the middle of
				    the screen to take a seat for the next game, or to keep watching. */}
				{entreDeuxManches && !resteSpectateur && (
					<RejoindrePartie
						salleRemplie={salleRemplie}
						places={`${players.length}/${room.maxPlayers ?? "?"}`}
						enCours={prendrePlace.enCours}
						erreur={prendrePlace.erreur}
						onRejoindre={rejoindreProchainePartie}
						onRester={() => setResteSpectateur(true)}
						t={t}
					/>
				)}
			</Page>
		);
	}

	const score = ownState?.score ?? 0;
	// Score to beat: during the round, if there are opponents
	const afficherScoreABattre = roundRunning && opponents.length > 0;

	// Game info: score to beat (game; rule in the tooltip). Players and leader: JoueursLobby
	const infosPartie = (
		<dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 font-mono text-[clamp(9px,min(4.8cqw,2vh),1rem)] [&>dd]:whitespace-nowrap [&>dt]:truncate">
			{afficherScoreABattre && (
				<>
					<dt className="cursor-help opacity-75" title={t("winnerByScoreHint")}>
						{t("scoreToBeat")} <span aria-hidden="true">ⓘ</span>
						<span className="sr-only">{t("winnerByScoreHint")}</span>
					</dt>
					<dd
						className={`text-right font-bold ${
							(ownState?.score ?? 0) > scoreToBeat ? "text-[var(--text-accent)]" : ""
						}`}
					>
						{formatScore(scoreToBeat)}
					</dd>
				</>
			)}
		</dl>
	);

	return (
		<Page
			// --v: height taken outside the game area (header, footer, margins). The game area
			// is exactly 100dvh - --v: nothing scrolls.
			largeur={null}
			marges="mx-auto px-2 py-2 sm:px-4 sm:py-3"
			className="w-full max-w-[1800px] flex-1 gap-2 [--v:140px] sm:[--v:190px]"
		>
			{actionError && (
				<p role="alert" className="retro-box p-3 font-mono text-sm font-bold text-red-600">
					{errorText(actionError)}
				</p>
			)}

			{/* Layout: the grid in the middle, always as tall as possible (100dvh - --v);
			    its size never depends on the width. The modules adapt:
			    - "three": [next piece, opponents, chat] | grid | [tools, score, members, keys]
			    - "two"  : a single column of modules left of the grid (chat at the bottom)
			    - "stack": not enough width, the modules go under the grid (the page scrolls)
			    The module columns shrink down to MIN_COLONNE_MODULES before being moved.
			    No key reminder under 640 px (no keyboard). */}
			<div
				ref={setLayoutEl}
				style={{ ...DISPOSITIONS[layout], "--largeur-jeu": LARGEUR_JEU_CSS }}
				className={`grid justify-center gap-2 sm:gap-4 ${empile ? "" : "h-[calc(100dvh-var(--v))] min-h-[320px]"}`}
			>
				{/* Next piece (and toolbar if there is a single module column) */}
				<aside className={`flex w-full min-w-0 max-w-[24rem] flex-col gap-2 [grid-area:next] ${empile ? `justify-self-center ${MODULES_LARGEUR_JEU}` : "justify-self-end"}`}>
					{/* A single module column: the toolbar at the top, on the right */}
					{layout !== "three" && barreOutils}
					{modulesActifs && <PieceSuivante pieceId={ownState?.nextPiece ?? 0} />}
				</aside>

				{/* Opponents: grid seen from the side (spectrum), eliminated ones greyed out */}
				<aside className={`flex min-h-0 w-full min-w-0 max-w-[24rem] flex-col [grid-area:opp] ${empile ? `justify-self-center ${MODULES_LARGEUR_JEU}` : "justify-self-end"}`}>
					{modulesActifs && (
						<section
							aria-label={t("opponents")}
							className="retro-box flex max-h-full min-h-0 min-w-0 flex-col gap-2 p-2 sm:p-3"
						>
							<h2 className="border-b-2 border-[var(--border-main)] pb-1 text-center font-mono text-[10px] font-bold uppercase tracking-wider sm:pb-2 sm:text-xs">
								{t("opponents")} ({opponents.length})
							</h2>
							{opponents.length === 0 ? (
								<p className="text-center font-mono text-[10px] opacity-75 sm:text-xs">{t("waitingOpponents")}</p>
							) : (
								<ul className="grid min-h-0 grid-cols-[repeat(auto-fill,minmax(2rem,2.75rem))] justify-center gap-1.5 overflow-y-auto sm:grid-cols-[repeat(auto-fill,minmax(3rem,4.5rem))] sm:gap-2 lg:grid-cols-[repeat(auto-fill,minmax(3.5rem,5.5rem))] lg:gap-[clamp(0.5rem,0.8vw,1rem)]">
									{opponents.map((name) => {
										const out = lost.includes(name);
										// Final score at the end of the round, otherwise live score (sent with the spectrum)
										const opponentScore = scoreOf(name) ?? liveScores[name] ?? 0;
										return (
											// container-type: the GAME OVER adapts to the width of the card
											<li key={name} className="flex min-w-0 flex-col gap-1 [container-type:inline-size]">
												{/* Name above the window */}
												<span
													className="truncate border-b border-[var(--border-main)] pb-0.5 text-center font-mono text-[10px] font-bold leading-tight"
													title={name}
												>
													{room?.leader === name && "★ "}
													{name}
												</span>
												<GameTetris
													playerName={name}
													gameState={{ grid: grilleDepuisSpectre(spectra[name]), state: "running" }}
													showHeader={false}
													showGridLines={settings.showGrid}
													// Eliminated: GAME OVER right in their window (dark veil over the grid)
													// Size proportional to the card width (cqw units: 1cqw = 1 % of
													// the card): the badge always takes about 80 % of the width, on one line,
													// between 6 px and 22 px of text. "!": .retro-badge (index.css) would fix the size otherwise.
													overlay={
														out ? (
															<>
																<Badge taille="!px-[4cqw] !py-[2cqw]" className="whitespace-nowrap !text-[clamp(6px,11cqw,22px)] !leading-none">
																	GAME OVER
																</Badge>
																{/* Score under the GAME OVER: light bordered box, very bold, size
																    proportional to the card (a bit bigger than GAME OVER) */}
																<span className="whitespace-nowrap border-2 border-[var(--border-main)] bg-[var(--bg-input)] px-[3cqw] py-[1.5cqw] font-mono text-[clamp(8px,13cqw,26px)] font-black leading-none text-[var(--text-main)] shadow-[2px_2px_0px_var(--shadow-main)] [-webkit-text-stroke:0.5px_currentColor]">
																	{formatScore(opponentScore)}
																</span>
															</>
														) : null
													}
													overlayClassName="gap-[3cqw] p-1"
												/>
											</li>
										);
									})}
								</ul>
							)}
						</section>
					)}
				</aside>

				{/* Lobby chat: bottom left, under the opponents (fixed height, the messages scroll).
				    Missing during the game (messages keep arriving and are there back in the lobby) */}
				{chatVisible && (
					<ChatLobby
						onSend={envoyerChat}
						messages={chatMessages}
						username={username}
						t={t}
						className={`h-56 w-full min-w-0 max-w-[24rem] [grid-area:chat] ${empile ? `justify-self-center ${MODULES_LARGEUR_JEU}` : "justify-self-end"}`}
					/>
				)}

				{/* Centre: my grid, as large as possible */}
				<section
					aria-label={t("myBoard")}
					// Size set by the height alone (see largeurGrille); capped to the screen width
					// only when even alone it does not fit (phone in portrait)
					style={{ width: "var(--largeur-jeu)" }}
					className={`retro-box relative p-2 [grid-area:grid] sm:p-4 ${empile ? "justify-self-center" : "self-start"}`}
				>
					{/* Shake started by the garbage effect (Web Animations: the grid is not re-rendered) */}
					<div ref={grilleRef}>
						<GameTetris
							playerName={username || "…"}
							gameState={ownState}
							showHeader={false}
							showGridLines={settings.showGrid}
							showGhost={settings.ghostPiece}
							overlay={overlay}
						/>
					</div>
					{/* Garbage sent: same computation as penaltyToSend (back/game/board.js) */}
					<AnimLignes anim={animLignes} malus={animLignes && opponents.length > 0 ? malusEnvoyes(animLignes.n, animLignes.renvoyes) : 0} />
					{malusAnim && (
						<div key={malusAnim.id} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
							<div className="malus-flash absolute inset-0" />
							<Badge taille="px-3 py-1" className="malus-pop absolute bottom-[12%] left-1/2 whitespace-nowrap !border-red-900 !bg-red-600 !text-base !text-white shadow-[3px_3px_0_#000] sm:!text-xl">
								+{malusAnim.n} {t("penaltyReceived")}
							</Badge>
						</div>
					)}
					<span className="sr-only" aria-live="polite">
						{malusAnim ? `+${malusAnim.n} ${t("penaltyReceived")}` : ""}
					</span>
				</section>

				{/* Info: score / lines / level, the game, key reminder */}
				<aside className={`flex min-h-0 w-full min-w-0 max-w-[26rem] flex-col gap-2 overflow-y-auto [grid-area:info] [@media(min-height:800px)]:gap-4 ${empile ? `justify-self-center ${MODULES_LARGEUR_JEU}` : layout === "two" ? "justify-self-end" : "justify-self-start"}`}>
					{/* Toolbar (Grid, lobby, Quit) at the top of the right column */}
					{layout === "three" && barreOutils}
					{modulesActifs && (
						<section
							aria-label={t("score")}
							className="retro-box p-2 [container-type:inline-size] sm:p-3"
						>
							<dl className="flex flex-col divide-y-2 divide-[var(--border-main)] font-mono">
								{[
									{ label: t("score"), value: formatScore(score), accent: true },
									{ label: t("lines"), value: ownState?.lines ?? 0 },
								].map((row) => (
									<div
										key={row.label}
										className="flex flex-wrap items-baseline justify-between gap-x-2 py-1 first:pt-0 last:pb-0 [@media(min-height:800px)]:py-1.5"
									>
										<dt className="text-[clamp(0.7rem,min(5.5cqw,2vh),1.1rem)] font-bold uppercase tracking-[0.15em] opacity-80">{row.label}</dt>
										{/* Arcade-style values: very bold, aligned digits, retro drop shadow.
										    Score: bright green with a black shadow; lines: text colour with a green shadow
										    (readable in light as well as dark theme) */}
										<dd
											className={`ml-auto font-black tabular-nums leading-none tracking-wide ${
												row.accent
													? "text-[clamp(1.4rem,min(14cqw,5.2vh),3.25rem)] text-[var(--btn-green-light)] [text-shadow:3px_3px_0_var(--shadow-main)]"
													: "text-[clamp(1.1rem,min(9cqw,3.4vh),2.25rem)] [text-shadow:2px_2px_0_var(--btn-green-bg)]"
											}`}
										>
											{row.value}
										</dd>
									</div>
								))}
							</dl>
							{/* Game info in the same module (saves height) */}
							{afficherScoreABattre && (
								<div className="mt-2 border-t-2 border-dashed border-[var(--border-main)]/40 pt-2">{infosPartie}</div>
							)}
						</section>
					)}

					{/* Members of the room: only in the lobby, like the chat (removed during the game) */}
					{chatVisible && (
						<JoueursLobby
							room={room}
							username={username}
							lost={lost}
							t={t}
							peutInviter={isLeader && room?.state === "lobby"}
							onInvite={inviterJoueur}
						/>
					)}

					<div className="hidden sm:block">
						<RappelTouches touches={touchesDepuisReglages(settings.keybindings, { avecPause: false })} />
					</div>
				</aside>
			</div>
		</Page>
	);
}

// Panel in the middle of the screen for a spectator between two rounds: join the next game (if
// a seat is free) or keep watching. Not modal: the chat and the last grids stay usable behind it.
function RejoindrePartie({ salleRemplie, places, enCours, erreur, onRejoindre, onRester, t }) {
	const panneauRef = useRef(null);
	// Keyboard focus on the button when the panel appears (end of the round)
	useEffect(() => {
		panneauRef.current?.querySelector("button")?.focus({ preventScroll: true });
	}, []);
	return (
		<div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center p-4">
			<section
				ref={panneauRef}
				role="region"
				aria-labelledby="titre-prochaine-partie"
				className="retro-box rejoindre-partie pointer-events-auto flex w-full max-w-sm flex-col items-center gap-3 p-5 text-center shadow-[8px_8px_0px_var(--shadow-main)]"
			>
				<h2 id="titre-prochaine-partie" className="font-mono text-lg font-black uppercase">
					{t("spectatorNextTitle")}
				</h2>
				<p className="text-sm" aria-live="polite">
					{salleRemplie ? t("spectatorNextFull") : t("spectatorNextText")}
					{" "}
					<span className="whitespace-nowrap font-mono font-bold">({places})</span>
				</p>
				<Bouton
					type="button"
					variant="green"
					onClick={onRejoindre}
					disabled={salleRemplie || enCours}
					aria-busy={enCours}
					className="min-h-12 w-full px-4 py-2 font-mono text-base font-black uppercase"
				>
					{enCours ? "..." : t("spectatorJoinNext")}
				</Bouton>
				{erreur && (
					<p role="alert" className="text-sm font-bold text-red-600 dark:text-red-400">
						{erreur === "internal" || t(`roomErr_${erreur}`) === `roomErr_${erreur}` ? t("spectatorJoinError") : t(`roomErr_${erreur}`)}
					</p>
				)}
				<button type="button" onClick={onRester} className="font-mono text-xs font-bold underline underline-offset-2 opacity-80 hover:opacity-100">
					{t("spectatorStay")}
				</button>
			</section>
		</div>
	);
}
