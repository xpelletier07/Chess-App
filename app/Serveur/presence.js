// Suit quels joueurs sont connectés et gère leur compte à rebours.
// Rien n'est enregistré dans la base de données : tout est gardé en mémoire.

// Durée pendant laquelle un joueur peut revenir dans sa partie
export const RECONNECT_WINDOW_MS = 60_000

// gameId -> Map(userId -> { sockets, timer, deadline })
const games = new Map()

// retourne la fiche du joueur, et la crée au besoin
function getPlayer(gameId, userId) {
    const gameKey = Number(gameId)
    const userKey = Number(userId)
    if (!games.has(gameKey)) games.set(gameKey, new Map())
    const players = games.get(gameKey)
    if (!players.has(userKey)) {
        players.set(userKey, { sockets: new Set(), timer: null, deadline: null })
    }
    return players.get(userKey)
}

// comme getPlayer, mais sans rien créer
function findPlayer(gameId, userId) {
    return games.get(Number(gameId))?.get(Number(userId))
}

// arrête le compte à rebours du joueur
export function cancelCountdown(gameId, userId) {
    const player = findPlayer(gameId, userId)
    if (!player) return
    clearTimeout(player.timer)
    player.timer = null
    player.deadline = null
}

// le joueur arrive : on arrête son compte à rebours
// (on garde tous ses sockets, car il peut avoir plusieurs onglets)
export function addSocket(gameId, userId, socketId) {
    cancelCountdown(gameId, userId)
    getPlayer(gameId, userId).sockets.add(socketId)
}

// retourne true si le joueur n'a plus aucune connexion à la partie
export function removeSocket(gameId, userId, socketId) {
    const player = findPlayer(gameId, userId)
    if (!player || !player.sockets.delete(socketId)) return false
    return player.sockets.size === 0
}

// liste des sockets du joueur, pour lui envoyer un message
export function getSockets(gameId, userId) {
    return [...(findPlayer(gameId, userId)?.sockets ?? [])]
}

// appelle onExpire si le joueur ne revient pas à temps
// (sans effet s'il est connecté ou si le compte à rebours est déjà lancé)
export function startCountdown(gameId, userId, onExpire, delay = RECONNECT_WINDOW_MS) {
    const player = getPlayer(gameId, userId)
    if (player.sockets.size > 0 || player.timer) return
    player.deadline = Date.now() + delay
    player.timer = setTimeout(() => {
        player.timer = null
        onExpire()
    }, delay)
}

// en ligne ou non, et secondes restantes si hors ligne
export function getStatus(gameId, userId) {
    const player = findPlayer(gameId, userId)
    const online = Boolean(player?.sockets.size)
    return {
        online,
        secondsLeft: online || !player?.deadline
            ? null
            : Math.max(0, Math.ceil((player.deadline - Date.now()) / 1000))
    }
}

// partie terminée : on arrête tout et on oublie la partie
export function clearGame(gameId) {
    for (const player of games.get(Number(gameId))?.values() ?? []) {
        clearTimeout(player.timer)
    }
    games.delete(Number(gameId))
}
