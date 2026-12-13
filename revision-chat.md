# Révision du chat

Ce guide suit les échanges réels du projet. L’objectif est de comprendre le trajet d’une
action — interface → Socket.IO → logique serveur → base de données → notification — et de
pouvoir l’expliquer sans apprendre chaque ligne par cœur.

Les fichiers copiés dans `revison/` sont des supports de lecture. Les chemins ci-dessous
pointent vers ces copies ; les originaux du projet restent dans `src/` et `docs/`.

## 1. La carte générale

Il y a deux chats différents :

| Chat privé | Chat de lobby |
| --- | --- |
| Entre deux joueurs | Visible dans une room de jeu multijoueur |
| Événements `chat:*` | Événements `room:chat*` |
| Messages conservés dans la table `messages` | Messages gardés en mémoire par la room |
| Passe par `chat/chat.js` | Passe par `server.js` et `game/Room.js` |
| Limite : 500 caractères | Limite : 300 caractères, 50 derniers messages conservés |

Le chat privé et la présence utilisent la connexion Socket.IO du site. Le chat de lobby utilise
la connexion de jeu. Dans les deux cas, le navigateur envoie un événement et le serveur peut
répondre par un accusé de réception (callback) ou émettre un événement vers des joueurs.

Tu n’as pas besoin de lire [06-real-time.md](./docs/06-real-time.md) ni
[07-social-and-chat.md](./docs/07-social-and-chat.md) pour suivre cette révision : ces documents
sont en anglais et les notions utiles sont résumées ici.

Pour voir la connexion dans le code, ouvre [socketPartage.js](./src/front/src/socketPartage.js).

### Socket.IO et événements, en clair

**Socket.IO** est le moyen utilisé par le navigateur et le serveur pour garder un canal de
communication en temps réel. Imagine une ligne téléphonique ouverte : le navigateur peut parler
au serveur, et le serveur peut aussi envoyer une nouvelle information sans attendre une nouvelle
requête de la page.

Un **événement** est simplement le nom qui indique le type d’information envoyée. Par exemple :

| Nom dans le projet | Ce que cela veut dire |
| --- | --- |
| `chat:send` | Le navigateur demande à envoyer un message privé |
| `chat:message` | Le serveur annonce qu’un nouveau message a été envoyé |
| `chat:typing` | Le navigateur signale que le joueur écrit |
| `chat:presence` | Le serveur signale qu’un contact est en ligne ou hors ligne |
| `room:chat` | Un joueur envoie ou reçoit un message dans le chat du lobby |

Dans le code, **`emit` signifie envoyer** un événement et **`on` signifie écouter** un
événement. Exemple : le navigateur fait `emit("chat:send", ...)` ; le serveur écoute
`chat:send`, puis peut faire `emit("chat:message", ...)` ; le navigateur écoute alors
`chat:message`.

Parfois, l’envoi inclut une fonction de réponse (callback). Le serveur l’utilise pour répondre
directement à l’action, par exemple `{ message: ... }` ou `{ error: ... }`. C’est différent d’un
événement comme `chat:message`, qui sert à notifier les joueurs.

**À retenir :** une room `user:<id>` permet d’envoyer un événement à toutes les connexions
(par exemple plusieurs onglets) d’un joueur.

## 2. Parcours principal : envoyer un message privé

Suis un message d’Alice à Bob :

1. L’interface récupère le texte et le destinataire.
2. Le navigateur émet `chat:send` avec `{ to, content }`.
3. Le serveur vérifie et normalise le contenu, applique la limite de débit, vérifie le
   destinataire, les blocages et l’amitié.
4. La requête de base de données crée le message.
5. Le serveur émet `chat:message` aux rooms personnelles d’Alice et de Bob.
6. Chaque onglet concerné peut mettre à jour son interface ; l’émetteur reçoit aussi une
   réponse au callback.

La règle métier est importante : **seuls des amis peuvent s’envoyer de nouveaux messages**.
Un ancien échange reste lisible après la fin de l’amitié, mais on ne peut plus répondre ni
envoyer l’indication « écrit… ». Un blocage empêche l’échange dans les deux sens.

**À lire dans cet ordre :**

1. [messages.jsx](./src/front/src/messages.jsx) — cherche `envoyerMessage`, puis `envoyer` et
   `chat:send` ; observe aussi l’écoute de `chat:message`.
2. [chat.js](./src/back/chat/chat.js) — cherche `on('chat:send'` ; suis les vérifications, la
   sauvegarde et l’émission aux deux joueurs.
3. [chat.queries.js](./src/back/database/queries/chat.queries.js) — cherche
   `sendPrivateMessage` pour voir comment le message est écrit en base.
4. [chat.test.js](./src/back/chat/tests/chat.test.js) — repère les cas acceptés et refusés.

**Valeurs à connaître :** texte après suppression des espaces au début et à la fin ; au moins
un caractère ; 500 caractères maximum ; au plus 10 messages ou invitations par fenêtre de
10 secondes. Le serveur refuse aussi les utilisateurs invalides, les blocages et les personnes
qui ne sont pas amies.

## 3. Ouvrir une conversation, charger l’historique, marquer comme lu

- `chat:conversations` fournit la liste des conversations, le dernier message, le nombre de
  messages non lus et le statut en ligne.
- `chat:open` charge les 50 derniers messages et la relation avec l’autre joueur. Il marque
  aussi comme lus les messages reçus ; si des messages ont changé d’état, l’autre joueur reçoit
  `chat:read`.
- `chat:history` charge une page de 50 messages plus anciens à partir de `beforeId`.
- `chat:unread` donne le total des messages non lus.

Il n’existe pas de table « conversations » : une conversation est simplement l’ensemble des
lignes de la table des messages entre deux identifiants.

**À lire :**

1. Dans [messages.jsx](./src/front/src/messages.jsx), cherche `chat:conversations`, `chat:open`,
   `chat:history` et `chat:read`.
2. Dans [chat.js](./src/back/chat/chat.js), suis ces quatre événements.
3. Dans [chat.queries.js](./src/back/database/queries/chat.queries.js), regarde
   `getPrivateConversation`, `markPrivateConversationRead` et `countUnreadPrivate`.
4. [useChatNonLus.js](./src/front/src/useChatNonLus.js) montre comment le total alimente le
   badge de messages non lus.

**Détail utile pour expliquer la pagination :** la requête prend une ligne supplémentaire
(51 au lieu de 50) pour savoir s’il reste des messages plus anciens, puis remet les 50 résultats
dans l’ordre chronologique.

## 4. Présence en ligne et indicateur « écrit… »

Le serveur garde en mémoire un compteur de connexions par joueur. Ouvrir un deuxième onglet ne
doit donc pas créer une fausse arrivée ; le joueur passe hors ligne seulement après la
déconnexion de son dernier onglet.

- À la première connexion : les contacts concernés reçoivent `chat:presence`, et tout le monde
  reçoit `chat:online:changed`.
- À la dernière déconnexion : mêmes notifications avec le statut hors ligne.
- `chat:online` renvoie les joueurs visibles actuellement en ligne ; soi-même et les comptes
  bloqués ou supprimés sont exclus.
- `chat:typing` n’est transmis qu’entre amis.

**À lire :**

1. [chat.js](./src/back/chat/chat.js) — cherche `online`, `disconnect`, `chat:online` et
   `chat:typing`.
2. [useJoueursEnLigne.js](./src/front/src/useJoueursEnLigne.js) — actualisation de la liste des
   joueurs en ligne.
3. [messages.jsx](./src/front/src/messages.jsx) — écoute de `chat:presence`, `chat:typing` et
   `chat:online:changed`.

## 5. Chat de lobby : un autre mécanisme

À l’arrivée dans une room, le serveur envoie l’historique avec `room:chat:history`. Quand un
joueur envoie un message, le serveur vérifie la limite de débit, puis la room valide le texte
et diffuse `room:chat` à ses membres. Les messages sont gardés dans l’objet room, pas dans la
base de données ; ils disparaissent avec la room.

**À lire :**

1. [multiplayer.jsx](./src/front/src/multiplayer.jsx) — cherche les écouteurs
   `room:chat` / `room:chat:history` et l’émission `room:chat`.
2. [lobbyChat.jsx](./src/front/src/lobbyChat.jsx) — saisie, affichage et limite de 300 caractères.
3. [server.js](./src/back/server.js) — cherche `room:chat` et `room:chat:history`.
4. [Room.js](./src/back/game/Room.js) — cherche `addChatMessage` et vois la validation et la
   conservation des 50 derniers messages.
5. [roomManager.test.js](./src/back/game/tests/roomManager.test.js) — cas testés autour des rooms.

Le serveur limite le chat de lobby à 5 messages par fenêtre de 5 secondes. La page masque aussi
les messages des joueurs que l’utilisateur a bloqués ; ce n’est pas le même mécanisme que le
blocage des messages privés.

## 6. Invitations et lien avec les amis/blocages

Depuis une conversation, `chat:invite` envoie une invitation de jeu à un ami. Le serveur valide
le nom du lobby, le destinataire, les blocages, l’amitié et la limite de débit, puis envoie
`lobby:invite`. **L’invitation n’ajoute pas de message à la conversation.**

Les actions sociales (demande d’ami, suppression d’un ami, blocage) peuvent modifier ce qu’on a
le droit de faire dans le chat. Le serveur envoie alors `social:update`, et l’interface recharge
la relation.

**À lire si tu veux comprendre ce lien :**

- [socialRoutes.js](./src/back/social/socialRoutes.js) et
  [social.queries.js](./src/back/database/queries/social.queries.js) — relations et blocages.
- [components.jsx](./src/front/src/components.jsx) — notifications, messages non lus et invitations.
- [socialRoutes.test.js](./src/back/social/tests/socialRoutes.test.js) — cas sociaux testés.

## 7. Méthode de révision et questions à savoir expliquer

Pour chaque parcours, ferme les fichiers et réponds à voix haute :

1. Quel événement le navigateur émet-il, et avec quelles données ?
2. Quelles vérifications le serveur effectue-t-il, et pourquoi ?
3. Qu’est-ce qui est sauvegardé en base, gardé en mémoire, ou simplement diffusé ?
4. Qui reçoit la réponse ou la notification ?

Essaie ensuite d’expliquer sans notes :

- le trajet complet d’un message privé ;
- pourquoi un ancien échange peut être lisible sans pouvoir y répondre ;
- comment les messages passent à l’état « lu » ;
- pourquoi plusieurs onglets ne faussent pas la présence en ligne ;
- la différence fondamentale entre chat privé et chat de lobby.

Si tu manques de temps, révise dans cet ordre : **envoi privé → lecture/historique → lobby →
présence → invitations et détails sociaux**.
