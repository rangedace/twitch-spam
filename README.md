# twitch-chat-monitor

Service Node.js 26 LTS qui surveille plusieurs chats Twitch via EventSub WebSocket et publie une alerte Discord lorsqu’une commande atteint un seuil. Il utilise un compte Twitch autorisé en lecture du chat.

## 1. Créer une application et autoriser Twitch

1. Connectez-vous à la [console développeur Twitch](https://dev.twitch.tv/console/apps) avec un compte protégé par l’authentification à deux facteurs. Ouvrez **Applications → Register Your Application**.
2. Nommez l’application, enregistrez exactement `http://localhost:3000` comme **OAuth Redirect URL**, sélectionnez la catégorie **Chat Bot** et le type de client **Confidential** si la console le propose.
3. Ouvrez **Manage**, copiez le **Client ID**, puis générez un **Client Secret**. Conservez-les dans `TWITCH_CLIENT_ID` et `TWITCH_CLIENT_SECRET`. [Enregistrement d’une application Twitch](https://dev.twitch.tv/docs/authentication/register-app/)

Utilisez le flux **Authorization Code Grant** avec la seule permission `user:read:chat`. Dans le navigateur, autorisez l’application avec le compte Twitch qui lira les chats. Ce compte doit pouvoir rejoindre les chaînes configurées. [Autorisation OAuth Twitch](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#authorization-code-grant-flow) · [Autorisations de Channel Chat Message](https://dev.twitch.tv/docs/eventsub/reference/chat/#channel-chat-message)

Les commandes suivantes s’exécutent dans PowerShell 7 sur votre poste. Fermez au préalable tout service local qui écouterait sur le port 3000.

```powershell
$clientId = Read-Host 'Client ID Twitch'
$clientSecret = Read-Host 'Client Secret Twitch' -MaskInput
$redirect = 'http://localhost:3000'
$state = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
$callback = [Uri]::EscapeDataString($redirect)
$scope = [Uri]::EscapeDataString('user:read:chat')
$authUrl = "https://id.twitch.tv/oauth2/authorize?response_type=code&client_id=$clientId&redirect_uri=$callback&scope=$scope&state=$state&force_verify=true"
Start-Process $authUrl
```

Après avoir accepté, le navigateur ouvre `http://localhost:3000/?code=…&state=…`. La page peut afficher une erreur de connexion. Copiez l’URL complète depuis la barre d’adresse, puis échangez le code dans la même session PowerShell.

```powershell
$returned = [uri](Read-Host "URL de retour Twitch" -MaskInput)
$query = [System.Web.HttpUtility]::ParseQueryString($returned.Query)
if ($returned.Scheme -ne 'http' -or $returned.Host -ne 'localhost' -or $returned.Port -ne 3000 -or
    $returned.AbsolutePath -ne '/' -or $query['state'] -cne $state -or -not $query['code']) {
    throw 'Retour OAuth invalide ou autorisation refusée. Relancez le flux.'
}
$tokens = Invoke-RestMethod -Method Post -Uri 'https://id.twitch.tv/oauth2/token' -ContentType 'application/x-www-form-urlencoded' -Body @{
    client_id = $clientId
    client_secret = $clientSecret
    code = $query['code']
    grant_type = 'authorization_code'
    redirect_uri = $redirect
}
```

Récupérez `$tokens.access_token` et `$tokens.refresh_token` dans une session privée. Renseignez respectivement `TWITCH_ACCESS_TOKEN` et `TWITCH_REFRESH_TOKEN`. En cas de code expiré ou déjà utilisé, reprenez l’autorisation dans le navigateur.

## 2. Créer le webhook Discord

Dans **Paramètres du serveur → Intégrations → Webhooks**, créez un webhook, sélectionnez le salon des alertes, puis utilisez **Copier l’URL du webhook**. Collez l’URL dans `DISCORD_WEBHOOK_URL` et conservez-la comme un secret. Le service utilise l’API Discord v10 et l’embed désactive toutes les mentions automatiques. [Création d’un webhook Discord](https://support.discord.com/hc/fr/articles/228383668-Intro-aux-Webhooks) · [API Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)

## 3. Déployer

### Docker Compose

Depuis le dossier qui contient le dépôt, copiez `.env.example` vers `.env` et renseignez les paramètres Twitch, le webhook Discord et la liste des chaînes.

```bash
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose logs -f twitch-chat-monitor
```

Pour arrêter le service, utilisez `docker compose down`. Le volume nommé `oauth-tokens` est conservé entre déploiements. L’option `down -v` supprime le volume et les jetons renouvelés qu’il contient.

### Portainer

1. Dans l’environnement **Docker Standalone**, ouvrez **Stacks → Add stack**, puis choisissez **Git repository**. Cette méthode donne accès au Dockerfile et au code nécessaires à la construction.
2. Renseignez l’URL du dépôt, la référence Git et le chemin `docker-compose.yml`.
3. Dans **Environment variables**, ajoutez les valeurs une par une ou chargez votre fichier `.env`. Le fichier Compose les transmet explicitement au conteneur.
4. Cliquez sur **Deploy the stack**, puis ouvrez le conteneur pour consulter son état et ses logs.

Pour utiliser **Web editor** ou **Upload** avec le seul fichier Compose, construisez d’abord l’image sur le moteur Docker cible ou publiez-la dans un registre accessible. Dans la copie du fichier Compose, retirez `build` et `pull_policy: build`, puis indiquez le nom de l’image dans `image`. Avec une image construite localement, utilisez `pull_policy: never`. [Déployer une stack Portainer](https://docs.portainer.io/user/docker/stacks/add)

### Publier sur GitHub Container Registry

Le workflow GitHub Actions exécute les tests sur les pull requests vers `main` et avant chaque publication. Un push sur `main` publie `ghcr.io/rangedace/twitch-chat-monitor:latest` pour Linux AMD64 et ARM64. Un tag Git comme `v1.0.0` publie le tag Docker du même nom. Chaque publication reçoit aussi un tag `sha-<commit>`.

1. Dans le dépôt GitHub, ouvrez **Settings → Actions → General** et vérifiez que les workflows sont autorisés et que la politique autorise les actions officielles `actions/*` et les actions Docker `docker/*` du workflow.
2. Publiez le code et le workflow sur `main`, puis ouvrez l’onglet **Actions** du dépôt. Le job de publication demande `packages: write` et utilise le `GITHUB_TOKEN` fourni par GitHub. Aucun secret GitHub supplémentaire n’est requis.
3. Si le package existe déjà et le push reçoit un refus d’écriture, ouvrez **Packages → twitch-chat-monitor → Package settings → Manage Actions access**. Ajoutez le dépôt `rangedace/twitch-spam` avec le rôle **Write**, puis relancez le workflow. [Authentification GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-in-a-github-actions-workflow) · [Accès des workflows au package](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#ensuring-workflow-access-to-your-package)

### Déployer l’image GHCR dans Portainer

1. GHCR crée le package en visibilité privée par défaut. Pour le conserver privé, créez un [jeton GitHub personnel classique avec `read:packages`](https://github.com/settings/tokens/new?scopes=read:packages) depuis un compte qui a accès au package. Un package public peut être téléchargé sans jeton. [Authentification et visibilité GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
2. Dans Portainer, ouvrez **Registries → Add registry → Custom registry**. Renseignez `ghcr.io`, puis activez **Authentication** pour un package privé et saisissez le nom d’utilisateur GitHub et le jeton classique. Si le registre est restreint, autorisez son utilisation dans l’environnement qui héberge la stack. [Registre personnalisé Portainer](https://docs.portainer.io/admin/registries/add/custom)
3. Dans la stack, retirez le bloc `build` et remplacez les lignes `image` et `pull_policy` par les suivantes. Conservez les variables Twitch et Discord dans la stack. [Déployer une stack Portainer](https://docs.portainer.io/user/docker/stacks/add)

   ```yaml
   image: ghcr.io/rangedace/twitch-chat-monitor:latest
   pull_policy: always
   ```

Le workflow publie l’image. Pour prendre en compte une nouvelle version dans Portainer, redéployez la stack.

### Ajouter ou retirer des chaînes

Modifiez `TWITCH_CHANNELS` en utilisant les identifiants visibles dans les URL Twitch, par exemple `streamer1,streamer2`. Relancez `docker compose up -d` ou mettez à jour les variables et redéployez la stack dans Portainer. Le service résout les identifiants via Helix et vérifie que chaque chaîne existe au démarrage. [Consulter et modifier une stack Portainer](https://docs.portainer.io/user/docker/stacks/edit)

## Configuration

| Variable | Valeur par défaut | Utilisation |
| --- | --- | --- |
| `TWITCH_CLIENT_ID` | Obligatoire | Client ID de l’application Twitch. |
| `TWITCH_CLIENT_SECRET` | Obligatoire | Client Secret de la même application. |
| `TWITCH_ACCESS_TOKEN` | Obligatoire | Jeton d’accès utilisateur obtenu avec `user:read:chat`. |
| `TWITCH_REFRESH_TOKEN` | Obligatoire | Jeton de renouvellement issu du même échange OAuth. |
| `TWITCH_CHANNELS` | Obligatoire | De 1 à 100 identifiants de chaînes Twitch distincts, séparés par des virgules. |
| `DISCORD_WEBHOOK_URL` | Obligatoire | URL HTTPS de webhook `discord.com`, avec `thread_id` facultatif pour cibler un fil existant. |
| `COMMAND_PREFIX` | `!` | De 1 à 16 caractères, sensibles à la casse, sans espaces, virgules ni caractères de contrôle. |
| `COMMAND_REGEX` | Vide | Expression RE2 appliquée au premier mot après les filtres. En la renseignant, toutes les commandes correspondantes partagent un seuil et un cooldown par chaîne. |
| `DETECTION_THRESHOLD` | `7` | Seuil de 1 à 100 000 utilisateurs uniques ou messages selon le mode de comptage. |
| `DETECTION_WINDOW_SECONDS` | `30` | Fenêtre glissante de 1 à 3 600 secondes. |
| `COOLDOWN_SECONDS` | `300` | Délai de 0 à 604 800 secondes entre deux alertes pour le même couple chaîne–commande. La valeur `0` désactive le délai. |
| `UNIQUE_USERS_ONLY` | `true` | `true` applique le seuil au nombre de comptes Twitch uniques, `false` au nombre total de messages. |
| `COMMAND_ALLOWLIST` | Vide | Commandes complètes, préfixe inclus, séparées par des virgules. Vide, toutes les commandes sont admissibles. |
| `COMMAND_BLOCKLIST` | Vide | Commandes complètes exclues, même si elles figurent dans la liste d’autorisation. |
| `IGNORED_USERS` | `nightbot,streamelements,streamlabs` | Identifiants Twitch ignorés. Une valeur vide désactive le filtre. |
| `LOG_LEVEL` | `info` | Niveau minimum de log parmi `debug`, `info`, `warn` et `error`. |
| `TZ` | `Europe/Paris` | Fuseau IANA affiché dans l’embed. Son horodatage Discord natif dépend aussi des réglages du lecteur. |

Le service extrait le premier mot à partir du début du message. Par exemple, `!SoNg titre` compte pour `!song`. Les listes et les pseudos ignorés sont comparés en minuscules. La fenêtre mesure le temps de réception des messages par le service. Un nouveau message après le cooldown peut déclencher une alerte si la fenêtre courante atteint le seuil. Chaque embed contient le total de messages, le nombre d’utilisateurs uniques et un lien **Ouvrir le live sur Twitch** vers la chaîne qui a déclenché l’alerte.

### Regrouper plusieurs commandes

Dans Portainer, ajoutez `COMMAND_REGEX` aux variables de la stack avec la valeur `^!ca[tr]$`. Si vous avez collé le Compose dans le Web editor, ajoutez aussi `COMMAND_REGEX: "${COMMAND_REGEX-}"` sous `environment`. Dans un fichier `.env`, utilisez des guillemets simples pour conserver les caractères de l’expression.

```dotenv
COMMAND_REGEX='^!ca[tr]$'
```

Avec les valeurs par défaut, quatre viewers qui envoient `!cat` et trois autres qui envoient `!car` dans les 30 secondes déclenchent une seule alerte sur leur chaîne. Un viewer ayant envoyé les deux variantes compte une fois dans le seuil des utilisateurs uniques. L’embed affiche jusqu’à cinq variantes avec leur nombre de messages. Avec `^!ca[a-zA-Z]$`, les autres commandes de la même forme sont aussi prises en compte.

Saisissez le motif seul, sans délimiteurs `/…/`. La comparaison est insensible à la casse et les ancres `^` et `$` permettent d’exiger que le motif couvre la commande entière. `COMMAND_PREFIX` et les filtres restent appliqués. La syntaxe [RE2](https://github.com/google/re2/wiki/Syntax) accepte notamment les classes et les alternatives. Une expression syntaxiquement invalide ou non prise en charge, comme une référence arrière, entraîne une erreur de configuration au démarrage. Avec `COMMAND_REGEX` vide, chaque commande conserve son compteur et son cooldown par chaîne.

## Exploitation

- **Twitch.** Une seule connexion EventSub porte tous les abonnements. Le service limite ses tentatives d’inscription à 20 par tranche de 10 secondes et suit les délais renvoyés par Helix. Twitch applique aussi ses quotas au compte utilisé sur d’autres clients. Lors d’un transfert demandé par Twitch, le service garde l’ancienne connexion jusqu’à la bienvenue de la nouvelle. Une coupure franche déclenche une reconnexion avec temporisation exponentielle et recrée les abonnements. Twitch ne rejoue pas les messages de chat manqués pendant une coupure. [Limites de chat](https://dev.twitch.tv/docs/chat/#rate-limits) · [EventSub WebSocket](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/)
- **OAuth.** Le service valide le jeton au démarrage et au moins toutes les heures avec une connexion opérationnelle. Il renouvelle automatiquement un jeton expiré et enregistre la paire renouvelée dans `/app/data/oauth.json`. Le volume est initialisé pour l’utilisateur non-root de l’image. Conservez le volume lors des mises à jour et utilisez une seule instance par paire de jetons. Si Twitch refuse définitivement le renouvellement, réautorisez l’application, remplacez les deux jetons d’environnement et redéployez. La nouvelle paire prend le relais de celle enregistrée. [Validation OAuth](https://dev.twitch.tv/docs/authentication/validate-tokens/) · [Renouvellement OAuth](https://dev.twitch.tv/docs/authentication/refresh-tokens/)
- **Discord.** Les envois sont séquentiels, avec confirmation `wait=true`. Le service retente les réponses HTTP 429 et les erreurs qui surviennent avant l’établissement de la connexion. Un délai réseau après l’envoi ou une réponse 5xx laisse la livraison incertaine. Le service journalise alors le résultat sans rejouer la requête, puisque le webhook Discord ne fournit pas de clé d’idempotence. Une réponse 401, 403 ou 404 désactive les envois jusqu’au redéploiement. La file en mémoire est bornée à 256 alertes en attente. [Limites de débit Discord](https://docs.discord.com/developers/topics/rate-limits) · [API Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
- **Santé.** La sonde interne répond sur `127.0.0.1:8080/health`. Elle passe à l’état prêt lorsque toutes les souscriptions Twitch sont actives et qu’aucun refus définitif du webhook n’a été observé. Elle ne poste aucune alerte. Le conteneur récupère lui-même les coupures réseau. La politique de redémarrage Docker s’applique lorsque le processus se termine.
- **Arrêt et données.** SIGTERM et SIGINT ferment la connexion Twitch et donnent jusqu’à dix secondes à Discord pour vider la file. Les fenêtres, cooldowns et événements récents restent en mémoire, avec purge périodique. Les messages Twitch sont dédupliqués par identifiant de livraison et par identifiant de message dans la chaîne. Les redémarrages réinitialisent ces données. Seuls les jetons renouvelés sont persistés.

## Développement et tests

Avec Node.js 26 LTS, exécutez `npm ci` puis `npm test`. La suite utilise des horloges contrôlées et des réponses de test, sans secrets Twitch ni Discord. Pour lancer le service hors Docker, renseignez `.env` et exécutez `npm start`. Le répertoire local `data/` tient lieu de volume OAuth.
