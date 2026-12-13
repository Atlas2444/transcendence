import { useCallback, useEffect, useRef, useState } from "react";
import RappelTouches from "./rappelTouches.jsx";
import PieceSuivante from "./pieceSuivante.jsx";
import { useLocation, useNavigate } from "react-router-dom";
import Bouton from "./buttons.jsx"
import paramImg from "./image/param.png";
import avatarParDefaut from "./image/avatar.png";
import menu from "./image/menu.png";
import notif from "./image/notif.png";
import { useI18n } from "./i18n";
import { formatScore } from "./formatScore.js";
import { useSocialUpdates } from "./useSocialUpdates.js";
import { useConversationsNonLues } from "./useChatNonLus.js";
import { useSocketPartage } from "./socketPartage.js";

// Lobby invitation (sent by its leader): kept 10 min in the bell
const INVITATION_LOBBY_MS = 10 * 60 * 1000;

/** Full-width item of the settings menu. */
function Boutonparam({children, onClick}) {
	return (
		<Bouton onClick={onClick} className="w-full justify-start text-left">{children}</Bouton>
	);
}

// Square header button (menu, bell, gear) holding an icon.
function BoutonIcone({ children, ...props }) {
	return (
		<button
			type="button"
			className="flex h-12 w-12 shrink-0 cursor-pointer items-center justify-center sm:h-20 sm:w-20 md:h-24 md:w-24"
			{...props}
		>
			{children}
		</button>
	);
}

// Panel of a header drop-down menu. `className`: position and size (left-0 / right-0, width...).
function PanneauMenu({ children, className = "right-0 p-2.5" }) {
	return (
		<div className={`absolute z-20 mt-2 border-2 border-[var(--border-main)] bg-[var(--bg-surface)] shadow-[4px_4px_0px_var(--shadow-main)] ${className}`}>
			{children}
		</div>
	);
}

/** Item of the navigation menu. */
function BoutonNavbar({children, onClick}) {
	return (
		<Bouton onClick={onClick} className="w-full cursor-pointer text-left hover:underline">{children}</Bouton>
	);
}

// Drop-down menu that closes by itself: 2 s after the mouse has left the button
// and the menu (or 2 s after opening if the mouse is not on it, e.g. with the keyboard),
// and immediately on a page change.
const DELAI_FERMETURE_MS = 2000;

/** Returns [open, setOpen, zoneProps] of a self-closing drop-down menu. */
function useMenuAutoFermant() {
	const [open, setopen] = useState(false);
	const survole = useRef(false);
	// Keyboard focus in the menu: it does not close while it is browsed with Tab.
	const focusClavier = useRef(false);
	const minuteur = useRef(null);
	const { pathname } = useLocation();

	/** Cancels the planned closing. */
	const annuler = () => {
		clearTimeout(minuteur.current);
		minuteur.current = null;
	};
	/** Plans the closing in 2 s. */
	const programmer = () => {
		annuler();
		if (survole.current || focusClavier.current) return;
		minuteur.current = setTimeout(() => setopen(false), DELAI_FERMETURE_MS);
	};

	// Page change: immediate closing.
	useEffect(() => {
		setopen(false);
	}, [pathname]);

	// On opening, starts the countdown if neither the mouse nor the keyboard is
	// on the menu; on closing, forgets the timer.
	useEffect(() => {
		if (open) programmer();
		else annuler();
		// programmer / annuler only read refs: only the opening matters
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open]);

	useEffect(() => annuler, []);

	// To put on the div that holds the button AND the menu.
	const zoneProps = {
		onMouseEnter: () => {
			survole.current = true;
			annuler();
		},
		onMouseLeave: () => {
			survole.current = false;
			if (open) programmer();
		},
		// :focus-visible = focus coming from the keyboard (a mouse click does not block the closing).
		onFocus: (e) => {
			if (e.target.matches?.(":focus-visible")) {
				focusClavier.current = true;
				annuler();
			}
		},
		onBlur: (e) => {
			// The focus moves from one item of the menu to another: it stays open.
			if (e.currentTarget.contains(e.relatedTarget)) return;
			focusClavier.current = false;
			if (open) programmer();
		},
	};

	return [open, setopen, zoneProps];
}

// Logged-in account shown in the header: username and avatar (GET /api/auth/me). Reloaded on every
// page change and when the profile changes ("session:updated" event, sent by the Profile
// page after an avatar or username change). null: not logged in or not loaded yet.
export const SESSION_UPDATED_EVENT = "session:updated";

/** Logged-in account { username, avatarUrl }, or null. */
function useUtilisateurConnecte() {
	const [utilisateur, setUtilisateur] = useState(null);
	const { pathname } = useLocation();

	const charger = useCallback(async () => {
		try {
			const response = await fetch("/api/auth/me", { credentials: "same-origin" });
			if (!response.ok) {
				setUtilisateur(null);
				return;
			}
			const data = await response.json();
			setUtilisateur(
				data?.user?.username
					? { username: data.user.username, avatarUrl: data.user.avatarUrl || null }
					: null
			);
		} catch {
			// Network error: what is shown is kept
		}
	}, []);

	useEffect(() => {
		charger();
	}, [charger, pathname]);

	useEffect(() => {
		window.addEventListener(SESSION_UPDATED_EVENT, charger);
		return () => window.removeEventListener(SESSION_UPDATED_EVENT, charger);
	}, [charger]);

	return utilisateur;
}

/** Header avatar / gear menu: profile, settings, logout. */
function Parametre() {
	const [open, setopen, zoneProps] = useMenuAutoFermant();
	const navigate = useNavigate();
	const { t } = useI18n();
	const utilisateur = useUtilisateurConnecte();
	const [avatarCasse, setAvatarCasse] = useState(false);
	const avatarUrl = utilisateur?.avatarUrl;
	useEffect(() => setAvatarCasse(false), [avatarUrl]);
	const PSEUDO_MAX = 10;
	const pseudo = utilisateur?.username ?? "";
	const pseudoCourt = pseudo.length > PSEUDO_MAX ? `${pseudo.slice(0, PSEUDO_MAX)}...` : pseudo;

	/** Closes the menu and goes to this page. */
	const handleNav = (path) => {
		setopen(false);
		navigate(path);
	};

	return (
		<div className="relative" {...zoneProps}>
			{utilisateur ? (
				// Logged in: profile picture with the username below, in a single button (opens the same
				// menu as the gear). Username limited to 10 characters ("..." for the rest), shown in
				// full on hover (and on keyboard focus).
				<button
					type="button"
					onClick={() => setopen(!open)}
					aria-label={`${t("settings")} (${utilisateur.username})`}
					aria-expanded={open}
					className="retro-btn-ghost group flex shrink-0 cursor-pointer flex-col items-center gap-1 p-1 sm:p-1.5"
				>
					<img
						src={avatarUrl && !avatarCasse ? avatarUrl : avatarParDefaut}
						alt=""
						onError={() => setAvatarCasse(true)}
						className="h-10 w-10 shrink-0 border-2 border-[var(--border-main)] bg-[var(--bg-page)] object-cover sm:h-14 sm:w-14 md:h-16 md:w-16"
					/>
					<span
						title={utilisateur.username}
						className="whitespace-nowrap font-mono text-[10px] font-bold leading-none sm:text-xs md:text-sm"
					>
						<span className="group-hover:hidden group-focus-visible:hidden">{pseudoCourt}</span>
						<span className="hidden group-hover:inline group-focus-visible:inline">{utilisateur.username}</span>
					</span>
				</button>
			) : (
				<BoutonIcone onClick={() => setopen(!open)} aria-label={t("settings")}>
					<img
						src={paramImg}
						alt={t("settings")}
						className="icon-theme-invert icon-gear block h-full w-full object-contain"
					/>
				</BoutonIcone>
			)}
			{open && (
				<PanneauMenu className="right-0 min-w-48 p-2.5">
					<ul className="flex flex-col gap-2">
						<li>
							<Boutonparam onClick={() => handleNav("/setting")}>
								⚙️ {t("settings")}
							</Boutonparam>
						</li>
						<li>
							<Boutonparam onClick={() => handleNav("/profile")}>
								👤 {t("profile")}
							</Boutonparam>
						</li>
						<li>
							<Boutonparam onClick={() => handleNav("/friend")}>
								👥 {t("friends")}
							</Boutonparam>
						</li>
						<li>
							<Boutonparam onClick={() => handleNav("/help")}>
								❓ {t("help")}
							</Boutonparam>
						</li>
						<li>
							<Boutonparam onClick={() => handleNav("/logout")}>
								{t("logout")}
							</Boutonparam>
						</li>
					</ul>
				</PanneauMenu>
			)}
		</div>
	);
}
// Notifications: received friend requests (GET /api/social/requests). Reloaded every
// 30 s, when coming back to the tab, on every page change and when the Friends page handles
// a request ("notifications:refresh" event). Not logged in (401): empty list.
const NOTIF_REFRESH_MS = 30000;
export const NOTIF_REFRESH_EVENT = "notifications:refresh";

/** Notifications of the bell (friend requests, lobby invitations, unread messages) and the answer function. */
function useNotifications() {
	const [notifications, setNotifications] = useState([]);
	// Lobby invitations, received live ('lobby:invite'): one per lobby, the most recent
	const [invitations, setInvitations] = useState([]);
	const { pathname } = useLocation();
	const navigate = useNavigate();
	const socket = useSocketPartage();
	// Unread private messages: one notification per player ("X sent you a message"),
	// removed when the conversation is read (Messages page)
	const nonLues = useConversationsNonLues();
	// Conversation open on screen: its messages are read right away, no notification
	const conversationOuverte = Number(/^\/messages\/(\d+)/.exec(pathname)?.[1]) || null;
	const messages = nonLues.filter(({ user }) => user.id !== conversationOuverte).map(({ user, unread, lastMessage }) => ({
		id: `msg-${user.id}`,
		type: "message",
		userId: user.id,
		nom: user.username,
		nombre: unread,
		// Preview: their last message (not mine, if I answered in the meantime)
		apercu: lastMessage?.senderId === user.id ? lastMessage.content : null,
	}));

	useEffect(() => {
		if (!socket) return undefined;
		/** Keeps a received lobby invitation (replaces the previous one for the same lobby). */
		const surInvitation = ({ lobby, from } = {}) => {
			if (typeof lobby !== "string" || typeof from?.username !== "string") return;
			const invitation = { id: `lobby-${lobby}`, type: "lobby", lobby, nom: from.username, recue: Date.now() };
			setInvitations((liste) => [invitation, ...liste.filter((i) => i.lobby !== lobby)]);
		};
		socket.on("lobby:invite", surInvitation);
		return () => socket.off("lobby:invite", surInvitation);
	}, [socket]);

	// Invitations too old: removed (checked every minute)
	useEffect(() => {
		const intervalle = setInterval(() => {
			setInvitations((liste) => {
				const encore = liste.filter((i) => Date.now() - i.recue < INVITATION_LOBBY_MS);
				return encore.length === liste.length ? liste : encore;
			});
		}, 60_000);
		return () => clearInterval(intervalle);
	}, []);

	// Already in the lobby: its invitation no longer makes sense
	useEffect(() => {
		const lobby = /^\/lobby\/([^/]+)/.exec(pathname)?.[1];
		if (lobby) setInvitations((liste) => liste.filter((i) => i.lobby !== decodeURIComponent(lobby)));
	}, [pathname]);

	const charger = useCallback(async () => {
		try {
			const response = await fetch("/api/social/requests", { credentials: "same-origin" });
			if (!response.ok) {
				// 401 = not logged in: nothing to show. Other error: the current list is kept.
				if (response.status === 401) setNotifications([]);
				return;
			}
			const data = await response.json();
			setNotifications(
				(data.received ?? []).map(({ user }) => ({
					id: `ami-${user.id}`,
					type: "ami",
					userId: user.id,
					nom: user.username,
				}))
			);
		} catch {
			// Network unavailable: we will try again on the next reload.
		}
	}, []);

	useEffect(() => {
		charger();
	}, [charger, pathname]);

	// New request received (or cancelled): the bell updates right away.
	// The reload every 30 s stays as a fallback if the real-time connection is cut.
	useSocialUpdates(charger);

	useEffect(() => {
		/** Reloads when the tab becomes visible again. */
		const onVisible = () => {
			if (!document.hidden) charger();
		};
		const intervalle = setInterval(() => {
			if (!document.hidden) charger();
		}, NOTIF_REFRESH_MS);
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener(NOTIF_REFRESH_EVENT, charger);
		return () => {
			clearInterval(intervalle);
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener(NOTIF_REFRESH_EVENT, charger);
		};
	}, [charger]);

	// Accept / decline: the notification disappears right away, then we reload.
	// Lobby invitation: "accept" takes you there, "decline" forgets it.
	const repondre = async (notification, action) => {
		if (notification.type === "message") {
			navigate(`/messages/${notification.userId}`);
			return;
		}
		if (notification.type === "lobby") {
			setInvitations((liste) => liste.filter((i) => i.id !== notification.id));
			if (action === "accept") navigate(`/lobby/${encodeURIComponent(notification.lobby)}`);
			return;
		}
		setNotifications((liste) => liste.filter((n) => n.id !== notification.id));
		try {
			await fetch(`/api/social/requests/${notification.userId}/${action}`, {
				method: "POST",
				credentials: "same-origin",
			});
		} catch {
			// Failure: the reload below will bring the request back if it is still there.
		}
		await charger();
		window.dispatchEvent(new Event(NOTIF_REFRESH_EVENT));
	};

	return { notifications: [...invitations, ...messages, ...notifications], repondre };
}

// Unread private message: a click opens the conversation (it is then marked as read)
function NotifMessage({ notification, onRepondre }) {
	const { t } = useI18n();
	return (
		<li className="border-b-2 border-[var(--border-main)] py-2 first:pt-0 last:border-b-0 last:pb-0">
			<button
				type="button"
				onClick={() => onRepondre(notification, "accept")}
				className="w-full cursor-pointer text-left font-mono text-sm hover:opacity-80"
			>
				✉ {t("messageNotif").replace("{name}", notification.nom)}
				{notification.apercu && (
					// Message preview (2 lines at most); an invitation to play is summarized
					<span className="my-1 line-clamp-2 break-words border-l-2 border-[var(--border-main)] pl-2 font-sans text-xs italic opacity-85">
						{/^\[\[lobby:[A-Za-z0-9_-]{3,20}\]\]$/.test(notification.apercu)
							? `🎮 ${t("chatInviteShort")}`
							: notification.apercu}
					</span>
				)}
				{notification.nombre > 1 && (
					<span className="block text-xs opacity-75">
						{t("messageNotifCount").replace("{n}", notification.nombre)}
					</span>
				)}
			</button>
		</li>
	);
}

/** Lobby invitation in the bell, with Join / Ignore buttons. */
function InvitationLobby({ notification, onRepondre }) {
	const { t } = useI18n();
	return (
		<li className="flex flex-col gap-1.5 border-b-2 border-[var(--border-main)] py-2 first:pt-0 last:border-b-0 last:pb-0">
			<p className="font-mono text-sm">
				🎮 <strong>{notification.nom}</strong>
				<span className="block text-xs opacity-75">
					{t("lobbyInviteReceived")} <strong className="break-all">{notification.lobby}</strong>
				</span>
			</p>
			<div className="flex gap-2">
				<Bouton variant="green" onClick={() => onRepondre(notification, "accept")} className="flex-1 !px-2 !py-1 !text-xs">
					{t("lobbyInviteJoin")}
				</Bouton>
				<Bouton onClick={() => onRepondre(notification, "decline")} className="flex-1 !px-2 !py-1 !text-xs">
					{t("lobbyInviteIgnore")}
				</Bouton>
			</div>
		</li>
	);
}

/** Friend request in the bell, with Accept / Decline buttons. */
function DemandeAmi({ notification, onRepondre }) {
	const { t } = useI18n();
	return (
		<li className="flex flex-col gap-1.5 border-b-2 border-[var(--border-main)] py-2 first:pt-0 last:border-b-0 last:pb-0">
			<p className="font-mono text-sm">
				<strong>{notification.nom}</strong>
				<span className="block text-xs opacity-75">{t("friendRequestReceived")}</span>
			</p>
			<div className="flex gap-2">
				<Bouton variant="green" onClick={() => onRepondre(notification, "accept")} className="flex-1 !px-2 !py-1 !text-xs">
					{t("accept")}
				</Bouton>
				<Bouton onClick={() => onRepondre(notification, "decline")} className="flex-1 !px-2 !py-1 !text-xs">
					{t("refuse")}
				</Bouton>
			</div>
		</li>
	);
}

/** Header bell with its badge and the notification list. */
function Notif() {
	const [open, setopen, zoneProps] = useMenuAutoFermant();
	const { notifications, repondre } = useNotifications();
	const { t } = useI18n();
	const nombre = notifications.length;

	return (
		<div className="relative" {...zoneProps}>
			<BoutonIcone
				onClick={() => setopen(!open)}
				aria-label={nombre > 0 ? `${t("notifications")} (${nombre})` : t("notifications")}
			>
				{/* The badge is placed relative to the bell itself (not to the whole button). */}
				<span className="relative block h-[68%] w-[68%]">
					<img
						src={notif}
						alt=""
						className="icon-theme-invert icon-bell block h-full w-full object-contain"
					/>
					{nombre > 0 && (
						<span
							aria-hidden="true"
							className="notif-badge absolute -right-1.5 -top-1.5 sm:-right-2 sm:-top-2"
						>
							{nombre > 99 ? "99+" : nombre}
						</span>
					)}
				</span>
			</BoutonIcone>
			{open && (
				<PanneauMenu className="right-0 max-h-[70vh] w-64 overflow-y-auto p-2.5">
					{nombre === 0 ? (
						<p className="font-mono text-sm opacity-75">{t("noNotifications")}</p>
					) : (
						<ul>
							{notifications.map((n) =>
								n.type === "lobby" ? (
									<InvitationLobby key={n.id} notification={n} onRepondre={repondre} />
								) : n.type === "message" ? (
									<NotifMessage key={n.id} notification={n} onRepondre={repondre} />
								) : (
									<DemandeAmi key={n.id} notification={n} onRepondre={repondre} />
								)
							)}
						</ul>
					)}
				</PanneauMenu>
			)}
		</div>
	);
}

/** Header navigation menu. */
function Navigbar() {
	// Same self-closing menu as the gear and the notifications: closes 2 s after the mouse
	// has left, and on a page change (including through a link outside the menu)
	const [open, setopen, zoneProps] = useMenuAutoFermant();
	const navigate = useNavigate();
	const { t } = useI18n();
	/** Closes the menu and goes to this page. */
	const handleNav = (path) => {
		setopen(false);
		navigate(path);
	};

	return (
		<div className="relative" {...zoneProps}>
			<BoutonIcone
				onClick={() => setopen(!open)}
				aria-label={t("menu")}
				aria-expanded={open}
			>
				<img
					src={menu}
					alt=""
					className="icon-theme-invert block h-full w-full object-contain"
				/>
			</BoutonIcone>
			{open && (
				// No "Home" item: the TETRIS logo of the header goes there
				<PanneauMenu className="left-0 min-w-40 p-2">
					<ul className="flex flex-col gap-1.5">
						<li>
							<BoutonNavbar onClick={() => handleNav("/solo")}>
								{t("solo")}
							</BoutonNavbar>
						</li>
						<li>
							<BoutonNavbar onClick={() => handleNav("/lobby")}>
								{t("lobby")}
							</BoutonNavbar>
						</li>
						<li>
							<BoutonNavbar onClick={() => handleNav("/leaderboard")}>
								{t("leaderboard")}
							</BoutonNavbar>
						</li>
						<li>
							<BoutonNavbar onClick={() => handleNav("/messages")}>
								{t("messages")}
							</BoutonNavbar>
						</li>
					</ul>
				</PanneauMenu>
			)}
		</div>
	);
}

/** Site header: menu, logo, bell and account menu. */
function Entete() {
	const navigate = useNavigate();
	const { t } = useI18n();

	return (
		<header className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border-b-2 border-[var(--border-main)] bg-[var(--bg-surface)] px-3 py-2.5 sm:grid-cols-[1fr_auto_1fr] sm:gap-4 sm:px-6 sm:py-3">
			<div className="flex items-center justify-self-start">
				<Navigbar />
			</div>

			<div className="flex items-center justify-center justify-self-center">
				<button
					type="button"
					onClick={() => navigate("/accueil")}
					aria-label={t("home")}
					className="cursor-pointer"
				>
					<span className="title-logo text-4xl sm:text-6xl md:text-7xl">
						<span style={{ color: "var(--piece-Z)" }}>T</span>
						<span style={{ color: "var(--piece-L)" }}>E</span>
						<span style={{ color: "var(--piece-O)" }}>T</span>
						<span style={{ color: "var(--piece-S)" }}>R</span>
						<span style={{ color: "var(--piece-I)" }}>I</span>
						<span style={{ color: "var(--piece-T)" }}>S</span>
					</span>
				</button>
			</div>

			<div className="flex items-center gap-1.5 justify-self-end sm:gap-4">
				<Notif />
				<Parametre />
			</div>
		</header>
	);
}

const PIECE_PAR_ID = {
	1: { nom: "I", varCss: "--piece-I", symbole: "═", img: null },
	2: { nom: "O", varCss: "--piece-O", symbole: "■", img: null },
	3: { nom: "T", varCss: "--piece-T", symbole: "▲", img: null },
	4: { nom: "S", varCss: "--piece-S", symbole: "◆", img: null },
	5: { nom: "Z", varCss: "--piece-Z", symbole: "✕", img: null },
	6: { nom: "J", varCss: "--piece-J", symbole: "●", img: null },
	7: { nom: "L", varCss: "--piece-L", symbole: "★", img: null },
	// Garbage line (multiplayer), also the opponents' garbage in their mini-grids
	8: { nom: "penalty", varCss: "--piece-penalty", symbole: "▒", img: null },
	// Opponent column (spectrum) above their garbage
	9: { nom: "spectre", varCss: "--piece-spectre", symbole: "▪", img: null },
};

/** Empty 20 x 10 grid. */
function grilleVide() {
	return Array.from({ length: 20 }, () => Array(10).fill(0));
}

/** 20 x 10 grid of numbers from a grid (or its JSON); an empty grid if it is invalid. */
function normaliserGrille(grid) {
	let parsed = grid;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			parsed = null;
		}
	}
	if (!Array.isArray(parsed)) {
		return grilleVide();
	}
	return Array.from({ length: 20 }, (_, r) =>
		Array.from({ length: 10 }, (_, c) => Number(parsed[r]?.[c]) || 0)
	);
}

/** Game state from a raw payload (object, array or JSON), or null. */
function extrairePayload(rawState) {
	if (!rawState) return null;
	if (Array.isArray(rawState)) return rawState[0] ?? null;
	if (typeof rawState === "string") {
		try {
			const parsed = JSON.parse(rawState);
			return Array.isArray(parsed) ? parsed[0] ?? null : parsed;
		} catch {
			return null;
		}
	}
	return rawState;
}

/** One grid cell drawn with the colour of its piece (symbol added in colour-blind mode). */
function CasePiece({ piece, colorblind, className = "" }) {
	const symbole = colorblind !== "none" ? piece.symbole : "";

	if (piece.img) {
		return (
			<div
				className={`cb-cell relative flex h-full w-full items-center justify-center overflow-hidden ${className}`}
			>
				<img
					src={piece.img}
					alt={`Pièce ${piece.nom}`}
					className="h-full w-full object-fill select-none"
				/>
				{symbole && (
					<span className="cb-symbol pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
						{symbole}
					</span>
				)}
			</div>
		);
	}

	return (
		<div
			style={{ backgroundColor: `var(${piece.varCss})` }}
			className={`cb-cell relative flex h-full w-full items-center justify-center overflow-hidden border border-black shadow-[inset_1px_1px_0px_rgba(255,255,255,0.45)] ${className}`}
		>
			{symbole && (
				<span className="cb-symbol pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
					{symbole}
				</span>
			)}
		</div>
	);
}

/** Draws a Tetris grid from a game state, with the ghost piece and an optional overlay. */
function GameTetris({
	playerName = "alice",
	gameState = null,
	showHeader = true,
	className = "",
	// Grid lines visible (true by default: multiplayer does not change).
	showGridLines = true,
	// Ghost piece: landing cells of the current piece (gameState.ghost), transparent
	showGhost = false,
	// Content shown over the grid (start button, countdown, game over...).
	// If given, it replaces the default GAME OVER banner.
	overlay = null,
	// Classes of the overlay veil (margins...): to reduce for a small grid (opponents)
	overlayClassName = "gap-4 p-4",
}) {
	const [liveState, setLiveState] = useState(null);

	useEffect(() => {
		/** Takes the state of this player from a "red-tetris:state" event. */
		const handleEvent = (event) => {
			const detail = event?.detail;
			if (!detail) return;
			if (detail.playerName && detail.playerName !== playerName) return;
			setLiveState(detail.state ?? detail);
		};

		window.addEventListener("red-tetris:state", handleEvent);
		return () => window.removeEventListener("red-tetris:state", handleEvent);
	}, [playerName]);

	const data = extrairePayload(gameState ?? liveState);
	const grid = normaliserGrille(data?.grid);
	const score = data?.score ?? 0;
	const status = data?.state ?? "waiting";
	// Ghost cells "row-column" -> current piece (same colour, drawn transparent)
	const pieceFantome = showGhost ? PIECE_PAR_ID[Number(data?.currentPiece) || 0] : null;
	const casesFantome = new Set(
		pieceFantome && Array.isArray(data?.ghost) ? data.ghost.map(({ x, y } = {}) => `${y}-${x}`) : []
	);
	const colorblind =
		typeof document !== "undefined"
			? document.documentElement.getAttribute("data-colorblind") || "none"
			: "none";

	return (
		<div className={`flex w-full flex-col gap-3 ${className}`}>
			{showHeader && (
				<div className="flex items-center justify-between gap-2 border-b-2 border-[var(--border-main)] pb-2 font-mono text-xs sm:text-sm">
					<span className="font-bold uppercase tracking-wider">
						[{playerName}]
					</span>
					<span className="retro-badge px-2 py-0.5">{status}</span>
					<span className="font-bold text-[var(--text-accent)]">
						SCORE: {formatScore(score)}
					</span>
				</div>
			)}

			<div
				role="grid"
				aria-label={`Déroulement du jeu de ${playerName}`}
				className={`relative mx-auto grid aspect-[1/2] w-full grid-cols-10 grid-rows-[repeat(20,minmax(0,1fr))] gap-0 border-[3px] border-[var(--border-main)] bg-[var(--bg-page)] p-1.5`}
			>
				{grid.map((row, rIdx) =>
					row.map((cell, cIdx) => {
						const pieceId = Number(cell) || 0;
						const piece = PIECE_PAR_ID[pieceId];
						// Ghost only on an empty cell (the piece itself stays on top)
						const fantome = !piece && casesFantome.has(`${rIdx}-${cIdx}`);

						return (
							<div
								key={`${rIdx}-${cIdx}`}
								// No space between the cells: the pieces always have the same size.
								// The grid lines are only drawn on the empty cells.
								className={`flex items-center justify-center ${
									piece || fantome || !showGridLines
										? ""
										: "border-b border-r border-[var(--grid-line)] bg-[var(--grid-cell)]"
								}`}
							>
								{piece ? (
									<CasePiece piece={piece} colorblind={colorblind} />
								) : fantome ? (
									<CasePiece piece={pieceFantome} colorblind={colorblind} className="opacity-30" />
								) : null}
							</div>
						);
					})
				)}

				{overlay && (
					<div className={`absolute inset-0 flex flex-col items-center justify-center bg-black/75 text-center ${overlayClassName}`}>
						{overlay}
					</div>
				)}

				{!overlay && (status === "gameover" || status === "over") && (
					<div className="absolute inset-0 flex items-center justify-center bg-black/75 p-4">
						<span className="retro-badge px-3 py-1.5 text-sm">
							GAME OVER
						</span>
					</div>
				)}
			</div>
		</div>
	);
}

export {
	Parametre,
	Notif,
	Navigbar,
	Entete,
	RappelTouches,
	PieceSuivante,
	GameTetris,
	CasePiece,
	PIECE_PAR_ID,
	normaliserGrille,
	Boutonparam
};
