import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import Bouton from "./buttons.jsx";
import { useI18n } from "./i18n";
import { useSocketPartage } from "./socketPartage.js";
import { useSocialUpdates } from "./useSocialUpdates.js";
import { CHAT_LU_EVENT } from "./useChatNonLus.js";
import avatarParDefaut from "./image/avatar.png";
import { Badge, MessageVide, Page, StatutEnLigne } from "./ui.jsx";

// Live private messages (chat from the leauvray branch, plugged into our queries).
// Everything goes through the shared Socket.IO connection (socketPartage.js); the server is in
// back/chat/chat.js (list of events at the top of the file).
// /messages: list of conversations; /messages/:userId: conversation with this player
// (opened from the Friends page or a profile, even before any message was exchanged).

const MAX_LONGUEUR = 500; // = MAX_MESSAGE_LENGTH of the back
const ARRET_ECRITURE_MS = 2000; // "is typing" removed after 2 s without typing

// Invitation to play: a special message holding the lobby name (old invitations, still shown)
const INVITATION = /^\[\[lobby:([A-Za-z0-9_-]{3,20})\]\]$/;
/** Lobby name of an invitation message, or null. */
const lobbyInvite = (contenu) => INVITATION.exec(contenu)?.[1] ?? null;

const ERREURS = {
	empty: "chatErrEmpty",
	too_long: "chatErrTooLong",
	rate_limited: "chatErrRateLimited",
	blocked: "chatErrBlocked",
	not_friends: "chatErrNotFriends",
	invalid_user: "chatErrInvalidUser",
};

/** Avatar of a player (default avatar if they have none). */
function Avatar({ user, className = "h-8 w-8" }) {
	return (
		<img
			src={user.avatarUrl || avatarParDefaut}
			alt=""
			onError={(e) => {
				if (e.currentTarget.src !== avatarParDefaut) e.currentTarget.src = avatarParDefaut;
			}}
			className={`${className} shrink-0 rounded-full border-2 border-[var(--border-main)] bg-[var(--bg-surface)] object-cover`}
		/>
	);
}

const HAUTEUR_MIN_CHAT = 320; // below that, the page scrolls instead of squashing the chat

// Height of the chat box: exactly the space left on screen (everything above,
// site and page header, and everything below, margins and footer, whatever
// their size depending on the width). The list and the messages scroll, not the
// page nor the box. Computed again on resize and when the page header changes.
// el: the box (callback ref: measuring starts when it appears).
function useHauteurRestante(el, vue) {
	const [hauteur, setHauteur] = useState(null);
	useLayoutEffect(() => {
		if (!el) return undefined;
		/** Measures the space left and sets the height of the box. */
		const mesurer = () => {
			const haut = el.getBoundingClientRect().top + window.scrollY;
			// Space taken under the box: bottom margin of the page + what follows (footer). Not
			// the free space of <main> (flex-1), which grows when the box shrinks.
			const main = el.closest("main") ?? el;
			const basMain = main.getBoundingClientRect().bottom + window.scrollY;
			const dessous =
				document.documentElement.scrollHeight - basMain + (parseFloat(getComputedStyle(main).paddingBottom) || 0);
			const h = Math.floor(window.innerHeight - haut - Math.max(dessous, 0));
			setHauteur(Math.max(HAUTEUR_MIN_CHAT, h));
		};
		mesurer();
		const observer = new ResizeObserver(mesurer);
		observer.observe(document.body);
		window.addEventListener("resize", mesurer);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", mesurer);
		};
	}, [el, vue]);
	return hauteur;
}

/** Messages page: conversations, live discussion, players online. */
export default function Messages() {
	const navigate = useNavigate();
	const { userId: userIdParam } = useParams();
	const { t, language } = useI18n();
	const socket = useSocketPartage();

	const [moi, setMoi] = useState(null); // id of the logged-in player
	const [conversations, setConversations] = useState(null); // null: loading
	const [connectes, setConnectes] = useState(null); // players online (without me or blocks); null: loading
	const [actif, setActif] = useState(null); // { user, online, blocked, friends, messages, hasMore }
	const [chargementActif, setChargementActif] = useState(false);
	const [ecrit, setEcrit] = useState(false); // the other player is typing
	const [recherche, setRecherche] = useState("");
	const [nouveauMessage, setNouveauMessage] = useState("");
	const [erreur, setErreur] = useState("");
	const [envoi, setEnvoi] = useState(false);
	const [demandeAmi, setDemandeAmi] = useState(false); // friend request being sent
	const zoneMessagesRef = useRef(null); // scrolling area (scrollbar)
	const [cadreEl, setCadreEl] = useState(null); // list + conversation box (height = space left)
	const actifIdRef = useRef(null); // conversation shown (to ignore late answers)
	const ecritTimerRef = useRef(null);
	const jEcrisRef = useRef(false);
	const jEcrisTimerRef = useRef(null);

	const autreId = Number(userIdParam) || null;

	const dateLocale = { fr: "fr-FR", en: "en-GB", es: "es-ES" }[language] ?? "fr-FR";
	/** Time of a message, with the date if it is not today. */
	const formaterHeure = (date) => {
		const d = new Date(date);
		const aujourdhui = d.toDateString() === new Date().toDateString();
		return aujourdhui
			? d.toLocaleTimeString(dateLocale, { hour: "2-digit", minute: "2-digit" })
			: d.toLocaleDateString(dateLocale, { day: "2-digit", month: "2-digit" });
	};

	// Logged-in account: used to know which messages are mine
	useEffect(() => {
		let actifEffet = true;
		fetch("/api/auth/me")
			.then((r) => (r.ok ? r.json() : null))
			.then((data) => {
				if (actifEffet && data?.user?.id) setMoi(data.user.id);
			})
			.catch(() => {});
		return () => {
			actifEffet = false;
		};
	}, []);

	const chargerConversations = useCallback(() => {
		socket?.emit("chat:conversations", (res) => {
			if (res?.conversations) setConversations(res.conversations);
		});
	}, [socket]);

	// Players online: asked again on every arrival / departure announced by the server
	const chargerConnectes = useCallback(() => {
		socket?.emit("chat:online", (res) => {
			if (Array.isArray(res?.users)) setConnectes(res.users);
		});
	}, [socket]);

	const ouvrir = useCallback(
		(id) => {
			if (!socket || !id) return;
			socket.emit("chat:open", { userId: id }, (res) => {
				if (actifIdRef.current !== id) return;
				setChargementActif(false);
				if (res?.error) {
					setActif(null);
					setErreur(t(ERREURS[res.error] ?? "chatErrGeneric"));
					return;
				}
				setActif(res);
				// Conversation read: menu badge and list up to date
				window.dispatchEvent(new Event(CHAT_LU_EVENT));
				setConversations((liste) =>
					liste?.map((c) => (c.user.id === id ? { ...c, unread: 0 } : c)) ?? liste
				);
			});
		},
		[socket, t]
	);

	// Conversation of the URL
	useEffect(() => {
		actifIdRef.current = autreId;
		setEcrit(false);
		setErreur("");
		setNouveauMessage("");
		if (!autreId) {
			setActif(null);
			return;
		}
		setChargementActif(true);
		ouvrir(autreId);
	}, [autreId, ouvrir]);

	// Live events
	useEffect(() => {
		if (!socket) return;
		/** (Re)connection: reloads the conversations and the open conversation. */
		const surConnexion = () => {
			chargerConversations();
			chargerConnectes();
			if (actifIdRef.current) ouvrir(actifIdRef.current);
		};
		/** New message: adds it to the open conversation and updates the list. */
		const surMessage = (message) => {
			const autre = message.senderId === actifIdRef.current || message.receiverId === actifIdRef.current;
			if (autre) {
				setActif((a) =>
					a && !a.messages.some((m) => m.id === message.id) ? { ...a, messages: [...a.messages, message] } : a
				);
				if (message.senderId === actifIdRef.current) {
					setEcrit(false);
					socket.emit("chat:read", { userId: message.senderId }, () =>
						window.dispatchEvent(new Event(CHAT_LU_EVENT))
					);
				}
			}
			chargerConversations();
		};
		/** The other player read my messages: shows "Seen". */
		const surLu = ({ by }) => {
			if (by !== actifIdRef.current) return;
			const maintenant = new Date().toISOString();
			setActif((a) =>
				a ? { ...a, messages: a.messages.map((m) => (m.receiverId === by && !m.readAt ? { ...m, readAt: maintenant } : m)) } : a
			);
		};
		/** The other player started / stopped typing. */
		const surEcriture = ({ from, typing }) => {
			if (from !== actifIdRef.current) return;
			setEcrit(typing);
			clearTimeout(ecritTimerRef.current);
			if (typing) ecritTimerRef.current = setTimeout(() => setEcrit(false), ARRET_ECRITURE_MS * 2);
		};
		/** A contact went online / offline. */
		const surPresence = ({ userId, online }) => {
			setConversations((liste) => liste?.map((c) => (c.user.id === userId ? { ...c, online } : c)) ?? liste);
			setActif((a) => (a?.user.id === userId ? { ...a, online } : a));
		};

		// Arrivals / departures: grouped (several players at once = a single request)
		let connectesTimer = null;
		/** Asks again for the players online, grouped over 300 ms. */
		const surConnectesChange = () => {
			clearTimeout(connectesTimer);
			connectesTimer = setTimeout(chargerConnectes, 300);
		};

		chargerConversations();
		chargerConnectes();
		socket.on("connect", surConnexion);
		socket.on("chat:online:changed", surConnectesChange);
		socket.on("chat:message", surMessage);
		socket.on("chat:read", surLu);
		socket.on("chat:typing", surEcriture);
		socket.on("chat:presence", surPresence);
		return () => {
			socket.off("connect", surConnexion);
			socket.off("chat:online:changed", surConnectesChange);
			clearTimeout(connectesTimer);
			socket.off("chat:message", surMessage);
			socket.off("chat:read", surLu);
			socket.off("chat:typing", surEcriture);
			socket.off("chat:presence", surPresence);
		};
	}, [socket, chargerConversations, chargerConnectes, ouvrir]);

	// Block / unblock (Friends page, profile, other player): the state of the conversation is read again
	const relireApresSocial = useCallback(() => {
		chargerConversations();
		chargerConnectes();
		if (actifIdRef.current) ouvrir(actifIdRef.current);
	}, [chargerConversations, chargerConnectes, ouvrir]);
	useSocialUpdates(relireApresSocial);

	useEffect(
		() => () => {
			clearTimeout(ecritTimerRef.current);
			clearTimeout(jEcrisTimerRef.current);
		},
		[]
	);

	// New message (or conversation opened): we scroll to the bottom of the messages.
	// Loading older messages (added at the top) does not move the view.
	const dernierMessageId = actif?.messages.at(-1)?.id;
	useEffect(() => {
		const zone = zoneMessagesRef.current;
		if (zone) zone.scrollTop = zone.scrollHeight;
	}, [dernierMessageId, actif?.user.id, ecrit]);

	/** Tells the other player that I am (no longer) typing. */
	const signalerEcriture = (enTrain) => {
		if (!socket || !actif || jEcrisRef.current === enTrain) return;
		jEcrisRef.current = enTrain;
		socket.emit("chat:typing", { to: actif.user.id, typing: enTrain });
	};

	/** Updates the typed text and the "typing" signal. */
	const changerTexte = (valeur) => {
		setNouveauMessage(valeur);
		signalerEcriture(valeur.trim().length > 0);
		clearTimeout(jEcrisTimerRef.current);
		jEcrisTimerRef.current = setTimeout(() => signalerEcriture(false), ARRET_ECRITURE_MS);
	};

	/** Sends a message, then runs `apres` if it worked. */
	const envoyer = (contenu, apres) => {
		if (!socket || !actif || envoi) return;
		setEnvoi(true);
		socket.emit("chat:send", { to: actif.user.id, content: contenu }, (res) => {
			setEnvoi(false);
			if (res?.error) {
				setErreur(t(ERREURS[res.error] ?? "chatErrGeneric"));
				if (res.error === "blocked") setActif((a) => (a ? { ...a, blocked: true } : a));
				if (res.error === "not_friends") setActif((a) => (a ? { ...a, friends: false } : a));
				return;
			}
			setErreur("");
			apres?.();
		});
	};

	/** Sends the typed message. */
	const envoyerMessage = (e) => {
		e.preventDefault();
		const texte = nouveauMessage.trim();
		if (!texte) return;
		envoyer(texte, () => {
			setNouveauMessage("");
			clearTimeout(jEcrisTimerRef.current);
			signalerEcriture(false);
		});
	};

	// Invitation: a lobby with a random name (joining a lobby that does not exist creates it)
	// Friend request from a read-only conversation (or accepting theirs)
	const demanderEnAmi = async () => {
		if (!actif || demandeAmi) return;
		const id = actif.user.id;
		const accepter = actif.relationship === "request_received";
		setDemandeAmi(true);
		setErreur("");
		try {
			const res = await fetch(`/api/social/requests/${id}${accepter ? "/accept" : ""}`, { method: "POST" });
			const data = await res.json().catch(() => ({}));
			if (res.ok || data?.error === "REQUEST_ALREADY_SENT") {
				const amis = accepter || data?.status === "accepted";
				setActif((a) =>
					a?.user.id === id ? { ...a, friends: amis, relationship: amis ? "friends" : "request_sent" } : a
				);
			} else {
				setErreur(t("socialErrGeneric"));
			}
		} catch {
			setErreur(t("socialErrGeneric"));
		} finally {
			setDemandeAmi(false);
		}
	};

	// Invitation to play: no message in the conversation, the friend gets it in their bell
	// (chat:invite -> lobby:invite); we go straight to the new lobby.
	const inviterEnPartie = () => {
		if (!socket || !actif || envoi) return;
		const nom = `inv-${Math.random().toString(36).slice(2, 10)}`;
		setEnvoi(true);
		socket.emit("chat:invite", { to: actif.user.id, lobby: nom }, (res) => {
			setEnvoi(false);
			if (res?.error) {
				setErreur(t(ERREURS[res.error] ?? "chatErrGeneric"));
				if (res.error === "blocked") setActif((a) => (a ? { ...a, blocked: true } : a));
				if (res.error === "not_friends") setActif((a) => (a ? { ...a, friends: false } : a));
				return;
			}
			navigate(`/lobby/${nom}`);
		});
	};

	/** Loads 50 older messages. */
	const chargerPlusAnciens = () => {
		if (!socket || !actif?.messages.length) return;
		const id = actif.user.id;
		socket.emit("chat:history", { userId: id, beforeId: actif.messages[0].id }, (res) => {
			if (actifIdRef.current !== id || !res?.messages) return;
			setActif((a) => (a ? { ...a, messages: [...res.messages, ...a.messages], hasMore: res.hasMore } : a));
		});
	};

	/** Preview of the last message of a conversation. */
	const apercu = (message) => {
		if (!message) return t("noMessage");
		const texte = lobbyInvite(message.content) ? `🎮 ${t("chatInviteShort")}` : message.content;
		return message.senderId === moi ? `${t("chatYou")} : ${texte}` : texte;
	};

	const conversationsFiltrees = (conversations ?? []).filter((c) =>
		c.user.username.toLowerCase().includes(recherche.trim().toLowerCase())
	);
	// Player opened from a profile with no message exchanged yet: shown at the top of the list
	const listeAffichee =
		actif && !conversationsFiltrees.some((c) => c.user.id === actif.user.id) && !recherche.trim()
			? [{ user: actif.user, online: actif.online, unread: 0, lastMessage: null }, ...conversationsFiltrees]
			: conversationsFiltrees;

	const vueMobileListe = !autreId;
	const hauteurCadre = useHauteurRestante(cadreEl, vueMobileListe);
	const dernierLuId = actif?.messages.filter((m) => m.senderId === moi && m.readAt).at(-1)?.id;

	return (
		<Page largeur="min(96%,1200px)" marges="mx-auto px-1 py-3 sm:px-4 sm:py-6" className="flex-1 gap-3 sm:gap-6">
			{/* No visible header: the title stays for screen readers */}
			<h1 className="sr-only">{t("privateMessages")}</h1>

			{/* Main grid: conversations + discussion */}
			{/* Fixed height: the list and the messages scroll, the box does not grow */}
			<div
				ref={setCadreEl}
				style={hauteurCadre ? { height: hauteurCadre } : undefined}
				className="grid h-[calc(100dvh-16rem)] min-h-[320px] gap-4 md:grid-cols-[240px_minmax(0,1fr)] md:gap-4 lg:grid-cols-[310px_minmax(0,1fr)] lg:gap-6"
			>
				{/* Left column: conversations */}
				<aside className={`${vueMobileListe ? "flex" : "hidden"} retro-box min-h-0 flex-col overflow-hidden md:flex`}>
					<div className="border-b-[3px] border-[var(--border-main)] p-3">
						<label htmlFor="recherche-joueur" className="sr-only">
							{t("searchPlayer")}
						</label>
						<input
							id="recherche-joueur"
							type="text"
							value={recherche}
							onChange={(e) => setRecherche(e.target.value)}
							placeholder={`${t("searchPlayer")}...`}
							className="retro-input min-h-10 w-full px-3 py-1.5 font-mono text-xs sm:text-sm"
						/>
					</div>

					<ul className="chat-defilement min-h-0 flex-1 divide-y-2 divide-[var(--border-main)] overflow-y-auto">
						{conversations === null ? (
							<li><MessageVide className="p-4">...</MessageVide></li>
						) : listeAffichee.length > 0 ? (
							listeAffichee.map((c) => {
								const estActif = c.user.id === autreId;
								return (
									<li key={c.user.id}>
										<button
											type="button"
											onClick={() => navigate(`/messages/${c.user.id}`)}
											aria-current={estActif ? "true" : undefined}
											className={`${
												estActif
													? "bg-[var(--btn-green-bg)] text-[var(--btn-green-text)]"
													: "bg-transparent hover:bg-[var(--bg-page)]"
											} flex w-full cursor-pointer items-center gap-3 p-3.5 text-left transition-colors`}
										>
											<Avatar user={c.user} className="h-9 w-9" />
											<span className="flex min-w-0 flex-1 flex-col gap-1">
												<span className="flex items-center justify-between gap-2">
													<span className="truncate font-mono text-sm font-bold">{c.user.username}</span>
													{c.unread > 0 && (
														<span
															aria-label={`${c.unread} ${t("unreadMessages")}`}
															className="border-2 border-[var(--border-main)] bg-[var(--bg-page)] px-1.5 py-0.5 font-mono text-[11px] font-bold text-[var(--text-accent)]"
														>
															{c.unread}
														</span>
													)}
												</span>
												<span className="flex items-center justify-between gap-2">
													<StatutEnLigne online={c.online} />
													{c.lastMessage && (
														<span className="font-mono text-[11px] opacity-70">
															{formaterHeure(c.lastMessage.createdAt)}
														</span>
													)}
												</span>
												<span className={`truncate text-xs ${c.unread > 0 ? "font-bold" : "opacity-85"}`}>
													{apercu(c.lastMessage)}
												</span>
											</span>
										</button>
									</li>
								);
							})
						) : (
							<li>
								<MessageVide className="p-4">
									{recherche.trim() ? t("noPlayerFound") : t("chatNoConversation")}
								</MessageVide>
							</li>
						)}
					</ul>

					{/* Players online right now (without me, without blocks): a click opens the conversation */}
					<section
						aria-labelledby="titre-connectes"
						className="flex max-h-[45%] min-h-0 shrink-0 flex-col border-t-[3px] border-[var(--border-main)]"
					>
						<h2
							id="titre-connectes"
							className="flex items-center justify-between gap-2 bg-[var(--bg-page)] px-3 py-2 font-mono text-xs font-bold uppercase tracking-wider"
						>
							<span className="flex items-center gap-1.5">
								<span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-full border border-black bg-green-500" />
								{t("onlinePlayers")}
							</span>
							{connectes && <Badge taille="px-1.5 py-0.5" className="text-[11px]">{connectes.length}</Badge>}
						</h2>
						<ul className="chat-defilement min-h-0 flex-1 overflow-y-auto">
							{connectes === null ? (
								<li><MessageVide className="p-3">...</MessageVide></li>
							) : connectes.length > 0 ? (
								connectes.map((joueur) => (
									<li key={joueur.id}>
										<button
											type="button"
											onClick={() => navigate(`/messages/${joueur.id}`)}
											aria-current={joueur.id === autreId ? "true" : undefined}
											title={`${t("writeMessage")} ${joueur.username}`}
											className={`${
												joueur.id === autreId ? "bg-[var(--btn-green-bg)] text-[var(--btn-green-text)]" : "hover:bg-[var(--bg-page)]"
											} flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors`}
										>
											<Avatar user={joueur} className="h-7 w-7" />
											<span className="min-w-0 flex-1 truncate font-mono text-sm font-bold">{joueur.username}</span>
											<span aria-hidden="true" className="text-xs opacity-70">✉</span>
										</button>
									</li>
								))
							) : (
								<li><MessageVide className="p-3">{t("noOnlinePlayer")}</MessageVide></li>
							)}
						</ul>
					</section>
				</aside>

				{/* Right area: conversation */}
				<section className={`${!vueMobileListe ? "flex" : "hidden"} retro-box min-h-0 flex-col overflow-hidden md:flex`}>
					{actif ? (
						<>
							{/* Bar of the selected player */}
							{/* A single line at every width: button texts removed on phones */}
							<div className="flex items-center justify-between gap-2 border-b-[3px] border-[var(--border-main)] bg-[var(--bg-page)] px-2 py-2 sm:px-4 sm:py-3">
								<div className="flex min-w-0 items-center gap-2 sm:gap-3">
									<Bouton
										type="button"
										onClick={() => navigate("/messages")}
										aria-label={t("backToList")}
										title={t("backToList")}
										className="shrink-0 px-2.5 py-1 font-mono text-xs font-bold md:hidden"
									>
										←<span className="hidden sm:inline"> {t("backToList")}</span>
									</Bouton>
									<Avatar user={actif.user} className="h-8 w-8 shrink-0 sm:h-10 sm:w-10" />
									<div className="min-w-0">
										<Link
											to={`/profile/${actif.user.id}`}
											className="block truncate font-mono text-sm font-bold underline-offset-4 hover:underline sm:text-base"
										>
											{actif.user.username}
										</Link>
										<StatutEnLigne online={actif.online} />
									</div>
								</div>

								{/* You only write to (and invite) your friends */}
								{!actif.blocked && actif.friends && (
									<Bouton
										type="button"
										onClick={inviterEnPartie}
										disabled={envoi}
										aria-label={t("inviteToGame")}
										title={t("inviteToGame")}
										className="min-h-9 shrink-0 px-2.5 py-1 font-mono text-xs font-bold uppercase sm:px-3"
									>
										🎮<span className="hidden sm:inline"> {t("inviteToGame")}</span>
									</Bouton>
								)}
							</div>

							{/* Message history */}
							<div ref={zoneMessagesRef} className="chat-defilement flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4" aria-live="polite">
								{actif.hasMore && (
									<button
										type="button"
										onClick={chargerPlusAnciens}
										className="self-center font-mono text-xs underline underline-offset-2 hover:opacity-80"
									>
										↑ {t("chatLoadOlder")}
									</button>
								)}
								{actif.messages.length === 0 && (
									<p className="m-auto font-mono text-sm opacity-70">{t("noMessage")}</p>
								)}
								{actif.messages.map((msg) => {
									const estMoi = msg.senderId === moi;
									const lobby = lobbyInvite(msg.content);
									return (
										<div key={msg.id} className={`flex flex-col gap-1 ${estMoi ? "items-end" : "items-start"}`}>
											<div
												className={`${
													estMoi
														? "border-[var(--btn-green-border)] bg-[var(--btn-green-bg)] text-[var(--btn-green-text)]"
														: "border-[var(--border-main)] bg-[var(--bg-page)] text-[var(--text-main)]"
												} max-w-[88%] border-2 px-3 py-2 text-sm shadow-[3px_3px_0px_var(--shadow-main)] sm:max-w-[70%] sm:px-3.5`}
											>
												{lobby ? (
													<button
														type="button"
														onClick={() => navigate(`/lobby/${lobby}`)}
														className="cursor-pointer break-words text-left font-bold underline decoration-2 underline-offset-4"
													>
														🎮 {estMoi ? t("chatInviteSent") : t("chatInviteReceived").replace("{name}", actif.user.username)}
													</button>
												) : (
													<p className="whitespace-pre-wrap break-words">{msg.content}</p>
												)}
											</div>
											<span className="font-mono text-[11px] opacity-65">
												{formaterHeure(msg.createdAt)}
												{msg.id === dernierLuId && ` · ${t("chatSeen")}`}
											</span>
										</div>
									);
								})}
								{ecrit && (
									<p className="font-mono text-xs italic opacity-70">
										{t("chatTyping").replace("{name}", actif.user.username)}
									</p>
								)}
							</div>

							{erreur && (
								<p role="alert" className="px-4 pb-2 text-xs text-red-600">
									{erreur}
								</p>
							)}

							{/* Sending form */}
							{actif.blocked ? (
								<p className="border-t-[3px] border-[var(--border-main)] bg-[var(--bg-page)] p-3 text-center font-mono text-xs opacity-80">
									{t("chatBlockedInfo")}
								</p>
							) : !actif.friends ? (
								// Not (or no longer) friends: the conversation stays readable; button to send a friend request
								// (or accept theirs). Once friends: social:update opens the conversation again.
								<div className="flex flex-wrap items-center justify-center gap-2 border-t-[3px] border-[var(--border-main)] bg-[var(--bg-page)] p-3 text-center font-mono text-xs">
									<span className="opacity-80">{t("chatErrNotFriends")}</span>
									{actif.relationship === "request_sent" ? (
										<Bouton type="button" disabled className="min-h-9 px-3 py-1 font-mono text-xs font-bold uppercase">
											✓ {t("chatFriendRequestSent")}
										</Bouton>
									) : (
										<Bouton
											type="button"
											variant="green"
											disabled={demandeAmi}
											onClick={demanderEnAmi}
											className="min-h-9 px-3 py-1 font-mono text-xs font-bold uppercase"
										>
											{actif.relationship === "request_received" ? t("chatAcceptFriend") : t("chatAskFriend")}
										</Bouton>
									)}
								</div>
							) : (
								<form
									onSubmit={envoyerMessage}
									className="flex gap-2 border-t-[3px] border-[var(--border-main)] bg-[var(--bg-page)] p-2 sm:p-3"
								>
									<label htmlFor="champ-message" className="sr-only">
										{t("writeMessage")}
									</label>
									<input
										id="champ-message"
										type="text"
										value={nouveauMessage}
										maxLength={MAX_LONGUEUR}
										autoComplete="off"
										onChange={(e) => changerTexte(e.target.value)}
										placeholder={`${t("writeMessage")} ${actif.user.username}...`}
										className="retro-input min-h-11 min-w-0 flex-1 px-3 py-2 text-sm"
									/>
									<Bouton
										type="submit"
										variant="green"
										disabled={envoi || !nouveauMessage.trim()}
										className="min-h-11 shrink-0 px-3 py-2 font-mono text-xs font-bold uppercase tracking-wider sm:px-5 sm:text-sm"
									>
										{t("send")}
									</Bouton>
								</form>
							)}
						</>
					) : (
						<div className="flex flex-1 items-center justify-center p-6 text-center font-mono text-sm opacity-75">
							{chargementActif ? "..." : erreur || t("selectPlayer")}
						</div>
					)}
				</section>
			</div>
		</Page>
	);
}
