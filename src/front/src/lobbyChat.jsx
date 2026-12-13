import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import Bouton from "./buttons.jsx";
import { lienProfil } from "./playerProfile.jsx";
import avatarParDefaut from "./image/avatar.png";

// Modules of a multiplayer lobby page (multiplayer.jsx):
// - JoueursLobby: players and spectators present (room.members, sent with room:state);
// - ChatLobby: chat of the room (room:chat / room:chat:history events, back/server.js);
// - InviterLobby (inside JoueursLobby, for the leader only): invite friends in one click or
//   search a player by username (room:invite event; the guest gets it in their bell).
// The chat is kept in memory by the server with the room: it disappears when the room empties.

const MAX_LONGUEUR = 300; // = ROOM_CHAT_MAX_LENGTH (back/game/Room.js)

const ERREURS_CHAT = {
	chat_empty: "chatErrEmpty",
	chat_too_long: "roomChatErrTooLong",
	chat_rate_limited: "chatErrRateLimited",
};

const ERREURS_INVITATION = {
	invite_rate_limited: "chatErrRateLimited",
	invite_blocked: "lobbyInviteErrBlocked",
	invite_already_here: "lobbyInviteErrHere",
	room_full: "lobbyInviteErrFull",
	invite_not_now: "lobbyInviteErrNotNow",
	not_leader: "lobbyInviteErrNotLeader",
};
const DELAI_RECHERCHE_MS = 300;

// Row of a player to invite: avatar, username, button (Invite -> Invited)
function LigneInvitation({ joueur, etat, onInvite, t }) {
	return (
		<li className="flex items-center gap-2 py-1">
			<img
				src={joueur.avatarUrl || avatarParDefaut}
				alt=""
				onError={(e) => {
					if (e.currentTarget.src !== avatarParDefaut) e.currentTarget.src = avatarParDefaut;
				}}
				className="h-6 w-6 shrink-0 rounded-full border-2 border-[var(--border-main)] object-cover"
			/>
			<span className="min-w-0 flex-1 truncate font-bold">{joueur.username}</span>
			<Bouton
				type="button"
				variant={etat === "envoye" ? "ghost" : "green"}
				disabled={etat === "envoi" || etat === "envoye"}
				onClick={() => onInvite(joueur)}
				className="shrink-0 !px-2 !py-0.5 !text-[10px] sm:!text-xs"
			>
				{etat === "envoye" ? `✓ ${t("lobbyInviteSent")}` : t("lobbyInvite")}
			</Bouton>
		</li>
	);
}

// Invite players into the lobby (leader only): friends in one click, or search by username.
// presents: ids of the accounts already in the room (not offered).
export function InviterLobby({ presents, onInvite, t }) {
	const [ouvert, setOuvert] = useState(false);
	const [amis, setAmis] = useState(null); // null: loading
	const [recherche, setRecherche] = useState("");
	const [resultats, setResultats] = useState([]);
	const [etats, setEtats] = useState({}); // userId -> "envoi" | "envoye"
	const [erreur, setErreur] = useState("");

	// Friends: loaded when the panel opens
	useEffect(() => {
		if (!ouvert) return undefined;
		let actif = true;
		fetch("/api/social/friends")
			.then((r) => (r.ok ? r.json() : null))
			.then((data) => {
				if (actif) setAmis(Array.isArray(data?.friends) ? data.friends : []);
			})
			.catch(() => actif && setAmis([]));
		return () => {
			actif = false;
		};
	}, [ouvert]);

	// Search by username (after a short typing pause)
	useEffect(() => {
		const texte = recherche.trim();
		if (!texte) {
			setResultats([]);
			return undefined;
		}
		let actif = true;
		const timer = setTimeout(() => {
			fetch(`/api/social/users?query=${encodeURIComponent(texte)}`)
				.then((r) => (r.ok ? r.json() : null))
				.then((data) => {
					if (actif) setResultats(Array.isArray(data?.users) ? data.users : []);
				})
				.catch(() => {});
		}, DELAI_RECHERCHE_MS);
		return () => {
			actif = false;
			clearTimeout(timer);
		};
	}, [recherche]);

	/** Sends an invitation to this player. */
	const inviter = (joueur) => {
		setErreur("");
		setEtats((e) => ({ ...e, [joueur.id]: "envoi" }));
		onInvite(joueur.id, (res) => {
			if (res?.ok) {
				setEtats((e) => ({ ...e, [joueur.id]: "envoye" }));
				return;
			}
			setEtats((e) => {
				const suite = { ...e };
				delete suite[joueur.id];
				return suite;
			});
			setErreur(`${joueur.username} : ${t(ERREURS_INVITATION[res?.error] ?? "lobbyInviteErrGeneric")}`);
		});
	};

	/** Players of a list who are not already in the room. */
	const visibles = (liste) => liste.filter((j) => !presents.has(j.id));
	const amisVisibles = visibles(amis ?? []);
	const resultatsVisibles = visibles(resultats);

	return (
		<div className="flex flex-col gap-1.5 border-t-2 border-dashed border-[var(--border-main)]/40 pt-1.5">
			<button
				type="button"
				onClick={() => setOuvert((o) => !o)}
				aria-expanded={ouvert}
				className="flex items-center justify-between text-left text-[10px] font-bold uppercase tracking-wider hover:opacity-80 sm:text-xs"
			>
				<span>＋ {t("lobbyInvitePlayers")}</span>
				<span aria-hidden="true">{ouvert ? "▴" : "▾"}</span>
			</button>
			{ouvert && (
				<div className="flex flex-col gap-1.5">
					<label className="sr-only" htmlFor="inviter-recherche">
						{t("searchPlayer")}
					</label>
					<input
						id="inviter-recherche"
						type="search"
						value={recherche}
						onChange={(e) => setRecherche(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") e.currentTarget.blur();
						}}
						placeholder={`${t("searchPlayer")}...`}
						autoComplete="off"
						maxLength={20}
						className="retro-input w-full min-w-0 px-2 py-1 text-xs"
					/>
					{erreur && (
						<p role="alert" className="text-[11px] text-red-600">
							{erreur}
						</p>
					)}
					<div className="chat-defilement max-h-44 overflow-y-auto pr-1">
						{recherche.trim() ? (
							resultatsVisibles.length > 0 ? (
								<ul>
									{resultatsVisibles.map((j) => (
										<LigneInvitation key={j.id} joueur={j} etat={etats[j.id]} onInvite={inviter} t={t} />
									))}
								</ul>
							) : (
								<p className="py-1 text-[11px] opacity-70">{t("noPlayerFound")}</p>
							)
						) : (
							<>
								<h3 className="text-[10px] font-bold uppercase tracking-wider opacity-80">{t("friends")}</h3>
								{amis === null ? (
									<p className="py-1 text-[11px] opacity-70">...</p>
								) : amisVisibles.length > 0 ? (
									<ul>
										{amisVisibles.map((j) => (
											<LigneInvitation key={j.id} joueur={j} etat={etats[j.id]} onInvite={inviter} t={t} />
										))}
									</ul>
								) : (
									<p className="py-1 text-[11px] opacity-70">{t("lobbyInviteNoFriend")}</p>
								)}
							</>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

/** Name of a member, as a link to their profile if they have an account. */
function NomMembre({ membre }) {
	if (!membre.userId) return <span className="truncate">{membre.name}</span>;
	return (
		<Link
			to={lienProfil(membre.userId)}
			title={membre.name}
			className="truncate underline-offset-2 hover:underline focus-visible:underline"
		>
			{membre.name}
		</Link>
	);
}

// peutInviter: lobby leader before the game -> invitation panel (onInvite(userId, callback))
export function JoueursLobby({ room, username, lost = [], t, peutInviter = false, onInvite }) {
	const membres = room?.members ?? (room?.players ?? []).map((name) => ({ name, connected: true, spectator: false }));
	const joueurs = membres.filter((m) => !m.spectator);
	const spectateurs = membres.filter((m) => m.spectator);
	const enPartie = room?.state === "running" || room?.state === "paused" || room?.state === "countdown";

	/** Row of a member: name, leader, disconnected, eliminated. */
	const ligne = (membre) => {
		const elimine = enPartie && lost.includes(membre.name);
		return (
			<li
				key={`${membre.spectator ? "s" : "j"}-${membre.name}`}
				className={`flex items-center gap-1.5 py-0.5 ${elimine || !membre.connected ? "opacity-60" : ""}`}
			>
				<span aria-hidden="true" className="w-4 shrink-0 text-center">
					{membre.spectator ? "👁" : room?.leader === membre.name ? "★" : "•"}
				</span>
				<span className="flex min-w-0 flex-1 items-baseline gap-1 font-bold">
					<NomMembre membre={membre} />
					{membre.name === username && <span className="shrink-0 font-normal opacity-70">({t("you")})</span>}
				</span>
				{room?.leader === membre.name && !membre.spectator && <span className="sr-only">{t("leader")}</span>}
				{!membre.connected ? (
					<span className="shrink-0 text-[10px] opacity-80">{t("playerReconnecting")}</span>
				) : elimine ? (
					<span className="shrink-0 text-[10px] font-bold text-red-600">GAME OVER</span>
				) : null}
			</li>
		);
	};

	return (
		<section aria-label={t("lobbyMembers")} className="retro-box flex min-h-0 flex-col gap-1.5 p-2 font-mono text-xs sm:p-3 sm:text-sm">
			<h2 className="flex items-baseline justify-between border-b-2 border-[var(--border-main)] pb-1 text-[10px] font-bold uppercase tracking-wider sm:text-xs">
				<span>{t("players")}</span>
				<span>
					{joueurs.length} / {room?.maxPlayers ?? "—"}
				</span>
			</h2>
			<ul className="chat-defilement max-h-40 min-h-0 overflow-y-auto">{joueurs.map(ligne)}</ul>
			{spectateurs.length > 0 && (
				<>
					<h3 className="border-t-2 border-dashed border-[var(--border-main)]/40 pt-1 text-[10px] font-bold uppercase tracking-wider opacity-80 sm:text-xs">
						{t("spectators")} ({spectateurs.length})
					</h3>
					<ul className="chat-defilement max-h-24 min-h-0 overflow-y-auto">{spectateurs.map(ligne)}</ul>
				</>
			)}
			{peutInviter && onInvite && (
				<InviterLobby presents={new Set(membres.map((m) => m.userId).filter(Boolean))} onInvite={onInvite} t={t} />
			)}
		</section>
	);
}

/** Lobby chat: messages (blocked players hidden) and input field. */
export function ChatLobby({ onSend, messages, username, t, className = "" }) {
	const [texte, setTexte] = useState("");
	const [erreur, setErreur] = useState("");
	const [envoi, setEnvoi] = useState(false);
	const [bloques, setBloques] = useState(() => new Set()); // ids of the players I blocked
	const zoneRef = useRef(null);

	// Messages of the blocked players: hidden
	useEffect(() => {
		let actif = true;
		fetch("/api/social/blocks")
			.then((r) => (r.ok ? r.json() : null))
			.then((data) => {
				if (actif && Array.isArray(data?.blockedUsers)) setBloques(new Set(data.blockedUsers.map((u) => u.id)));
			})
			.catch(() => {});
		return () => {
			actif = false;
		};
	}, []);

	const visibles = messages.filter((m) => !m.userId || !bloques.has(m.userId));
	const dernierId = visibles.at(-1)?.id;
	useEffect(() => {
		const zone = zoneRef.current;
		if (zone) zone.scrollTop = zone.scrollHeight;
	}, [dernierId]);

	/** Sends the typed message. */
	const envoyer = (e) => {
		e.preventDefault();
		const contenu = texte.trim();
		if (!contenu || envoi) return;
		setEnvoi(true);
		onSend(contenu, (res) => {
			setEnvoi(false);
			if (res?.error) {
				setErreur(t(ERREURS_CHAT[res.error] ?? "chatErrGeneric"));
				return;
			}
			setErreur("");
			setTexte("");
		});
	};

	/** Time of a message (hours:minutes). */
	const heure = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

	return (
		<section aria-label={t("roomChat")} className={`retro-box flex min-h-0 flex-col gap-1.5 p-2 sm:p-3 ${className}`}>
			<h2 className="border-b-2 border-[var(--border-main)] pb-1 font-mono text-[10px] font-bold uppercase tracking-wider sm:text-xs">
				{t("roomChat")}
			</h2>
			<ol ref={zoneRef} aria-live="polite" className="chat-defilement flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-1 text-xs sm:text-sm">
				{visibles.length === 0 && <li className="m-auto font-mono text-xs opacity-60">{t("roomChatEmpty")}</li>}
				{visibles.map((m) => {
					const moi = m.name === username;
					return (
						<li key={m.id} className="break-words leading-snug">
							<span className="font-mono text-[10px] opacity-60">{heure(m.at)} </span>
							<span className={`font-mono font-bold ${moi ? "text-[var(--text-accent)]" : ""}`}>{m.name}</span>
							<span className="opacity-70"> : </span>
							<span className="whitespace-pre-wrap">{m.content}</span>
						</li>
					);
				})}
			</ol>
			{erreur && (
				<p role="alert" className="text-[11px] text-red-600">
					{erreur}
				</p>
			)}
			<form onSubmit={envoyer} className="flex gap-1.5">
				<label htmlFor="chat-lobby" className="sr-only">
					{t("writeMessage")}
				</label>
				<input
					id="chat-lobby"
					type="text"
					value={texte}
					maxLength={MAX_LONGUEUR}
					autoComplete="off"
					onChange={(e) => setTexte(e.target.value)}
					// Escape gives the keyboard back to the game
					onKeyDown={(e) => {
						if (e.key === "Escape") e.currentTarget.blur();
					}}
					placeholder={t("writeMessage")}
					className="retro-input min-h-9 min-w-0 flex-1 px-2 py-1 text-xs sm:text-sm"
				/>
				<Bouton
					type="submit"
					variant="green"
					disabled={envoi || !texte.trim()}
					className="min-h-9 shrink-0 px-3 py-1 font-mono text-[10px] font-bold uppercase sm:text-xs"
				>
					{t("send")}
				</Bouton>
			</form>
		</section>
	);
}
