import { Server } from "socket.io"
import * as repository from './repository/repository.js'
import jwt from "jsonwebtoken"
import { getColor, toState } from "./utils/gameState.js";
import * as presence from "./presence.js";
import { getClock, remainingFor } from "./utils/clock.js";

// initialise le serveur socket.io mais reste null tant que pas appellé
let io = null

// compte le nombre de spectateurs (sockets avec le rôle "spectator") dans une salle
function countSpectators(room) {
    const ids = io.sockets.adapter.rooms.get(room)
    if (!ids) return 0
    let count = 0
    for (const id of ids) {
        if (io.sockets.sockets.get(id)?.data.role === "spectator") count++
    }
    return count
}

// envoie le nombre de spectateurs à tous ceux dans la salle (joueurs et spectateurs)
function broadcastSpectators(room) {
    io.to(room).emit("game:spectators", { count: countSpectators(room) })
}

// fonction qui vient ajouter socket.io au serveur express
export function attachRealtime(server) {
    io = new Server(server, {
        cors: { origin: process.env.CLIENT_URL || "http://localhost:5173" },
        // détecte une coupure réseau en 10 s au maximum (45 s par défaut)
        pingInterval: 5000,
        pingTimeout: 5000
    });

    // middleware pour vérifier le token du joueur
    io.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        // si pas de token, on laisse passer mais on met user à null
        if (!token) {
            socket.data.user = null
            return next()
        }

        // jwt.verify LANCE une erreur si le token est invalide/expiré
        try {
            socket.data.user = jwt.verify(token, process.env.JWT_SECRET)
            next()
        } catch {
            next(new Error('Jeton invalide.'))
        }
    });

    // fonction de base qui gère tous les événements, mettre vos autres fonctions/évenements plus bas 
    io.on("connection", (socket) => {
        const userId = socket.data.user?.id ?? null
        console.log(`utilisateur ${userId ?? "invité"} connecté`)
        // parties où ce socket est un joueur (pas un spectateur) : gameId -> code
        socket.data.playing = new Map()
        socket.on("game:join", async ({ code }, ack) => {
            if (typeof ack !== "function") return
            try {
                //
                const game = await repository.getDetailsGameByCode(code)
                if (!game) {
                    return ack({
                        ok: false, error: "Partie introuvable"
                    })
                }

                // récupère la couleur (blancs ou noirs) pour la partie selon le user
                // 'w', 'b' ou null (spectateur, connecté ou invité)
                const couleur = getColor(game, userId)
                const role = couleur ?? "spectator"
                // rejoin la partie si tout est ok et retourne le ack
                const room = `game:${game.id}`
                // si le socket était déjà dans une autre partie, on la quitte
                if (socket.data.room && socket.data.room !== room) {
                    const oldRoom = socket.data.room
                    socket.leave(oldRoom)
                    broadcastSpectators(oldRoom)
                }
                socket.data.room = room
                socket.data.role = role
                socket.join(room)

                // on marque le joueur présent (les spectateurs ne comptent pas)
                let opponent = null
                if (couleur && game.state !== "finished" && socket.connected) {
                    presence.addSocket(game.id, userId, socket.id)
                    socket.data.playing.set(game.id, code)
                    if (game.state === "en cours") {
                        // si l'adversaire est absent, son compte à rebours doit tourner
                        watchGame(game)
                        opponent = opponentStatus(game, userId)
                        notifyOpponent(game, userId)
                    }
                }
                ack({
                    ok: true, role, state: toState(game, userId), opponent,
                    spectators: countSpectators(room)
                })
                // avertit tout le monde dans la partie du nouveau nombre de spectateurs
                broadcastSpectators(room)
            }
            catch (error) {
                console.error("Erreur pendant game:join", error)
                ack({
                    ok: false, error: "Erreur serveur"
                })
            }
        })

        // reconnexion : l'accueil demande si le joueur a une partie à reprendre
        socket.on("game:active", async (ack) => {
            if (typeof ack !== "function") return
            if (userId === null) return ack({ ok: false })
            try {
                const game = await repository.findActiveGame(userId)
                ack({ ok: true, game: game ?? null })
            }
            catch (error) {
                console.error("Erreur pendant game:active", error)
                ack({ ok: false })
            }
        })

        // déconnexion : onglet fermé, page quittée ou réseau coupé
        socket.on("disconnect", () => {
            for (const [gameId, code] of socket.data.playing) {
                // vrai seulement si le joueur n'a plus aucun onglet sur la partie
                if (presence.removeSocket(gameId, userId, socket.id)) {
                    handlePlayerLeft(gameId, code, userId)
                }
            }
        })

        // quand un spectateur quitte (fermeture d'onglet, retour à l'accueil...), on met à jour le compteur
        // au moment de "disconnect", le socket a déjà quitté ses salles
        socket.on("disconnect", () => {
            if (socket.data.room && socket.data.role === "spectator") {
                broadcastSpectators(socket.data.room)
            }
        })
    })

    return io;
}

// statut de l'adversaire de userId
function opponentStatus(game, userId) {
    const isCreator = Number(game.creator_id) === Number(userId)
    const opponentId = isCreator ? game.joiner_id : game.creator_id
    return {
        name: (isCreator ? game.joiner_username : game.creator_username) ?? null,
        ...presence.getStatus(game.id, opponentId)
    }
}

// prévient l'adversaire (et seulement lui) que le statut de userId a changé
function notifyOpponent(game, userId) {
    const isCreator = Number(game.creator_id) === Number(userId)
    const opponentId = isCreator ? game.joiner_id : game.creator_id
    const sockets = presence.getSockets(game.id, opponentId)
    if (sockets.length) {
        io.to(sockets).emit("game:opponent", opponentStatus(game, opponentId))
    }
}

// fin de partie par déconnexion : le joueur n'est pas revenu à temps
async function forfeitByDisconnect(gameId, code, userId) {
    try {
        // sans effet si la partie vient de se terminer autrement
        const result = await repository.forfeitGame(code, userId)
        if (result.error) return
        console.log(`Partie ${code} terminée par déconnexion`)
        await broadcastGameState(code)
    } catch (error) {
        console.error("Erreur lors de la fin de partie par déconnexion", error)
        // nouvel essai, par exemple si la base de données était indisponible
        presence.startCountdown(gameId, userId, () => forfeitByDisconnect(gameId, code, userId), 5000)
    }
}

// lance le compte à rebours de chaque joueur absent d'une partie en cours
export function watchGame(game, delay) {
    for (const playerId of [game.creator_id, game.joiner_id]) {
        presence.startCountdown(game.id, playerId,
            () => forfeitByDisconnect(game.id, game.code, playerId), delay)
    }
}

// un joueur vient de partir : on lance son compte à rebours et on prévient l'adversaire
async function handlePlayerLeft(gameId, code, userId) {
    // lancé avant la requête : un retour immédiat l'annule sans conflit
    presence.startCountdown(gameId, userId, () => forfeitByDisconnect(gameId, code, userId))
    try {
        const game = await repository.getDetailsGameByCode(code)
        if (game?.state === "en cours") {
            notifyOpponent(game, userId)
        } else {
            // quitter une partie qui n'est pas en cours n'a aucune conséquence
            presence.cancelCountdown(gameId, userId)
        }
    } catch (error) {
        console.error("Erreur après une déconnexion", error)
    }
}

// au démarrage du serveur, relance les comptes à rebours (avec 15 s de plus) et les pendules
export async function resumeCountdowns() {
    const games = await repository.findOngoingGames()
    for (const game of games) {
        watchGame(game, presence.RECONNECT_WINDOW_MS + 15_000)
        scheduleClock(game)
    }
}

// ---------- Pendule ----------
// un seul minuteur par partie, pour le joueur qui a le trait : gameId -> timeout
// il est en mémoire, mais le temps lui-même est en base : resumeCountdowns le recrée au démarrage
const clocks = new Map()

// arrête le minuteur de la partie (partie finie ou nouveau coup)
export function stopClock(gameId) {
    clearTimeout(clocks.get(Number(gameId)))
    clocks.delete(Number(gameId))
}

// déclenche la fin au temps dans ms millisecondes
function armClock(gameId, code, ms) {
    stopClock(gameId)
    // + 50 ms : le temps est sûrement écoulé quand le minuteur se déclenche
    clocks.set(Number(gameId), setTimeout(() => {
        clocks.delete(Number(gameId))
        endByTimeout(gameId, code)
    }, Math.max(0, ms) + 50))
}

// (re)lance le minuteur du joueur qui a le trait, d'après le temps enregistré
export function scheduleClock(game) {
    const clock = getClock(game)
    if (!clock.running) return stopClock(game.id)
    armClock(game.id, game.code, remainingFor(clock, clock.running))
}

// le temps du joueur qui a le trait est écoulé : il perd la partie
// la base décide (transaction) : sans effet si un coup ou un abandon est arrivé juste avant
export async function endByTimeout(gameId, code) {
    try {
        const result = await repository.timeoutGame(code)
        if (result.error) {
            // déclenché trop tôt (horloges légèrement décalées) : on réessaie plus tard
            if (result.remainingMs > 0) {
                const game = await repository.getDetailsGameByCode(code)
                if (game) scheduleClock(game)
            }
            return result
        }
        console.log(`Partie ${code} terminée au temps`)
        await broadcastGameState(code)
        return result
    } catch (error) {
        console.error("Erreur lors de la fin de partie au temps", error)
        // nouvel essai, par exemple si la base de données était indisponible
        armClock(gameId, code, 5000)
        return { error: "Erreur serveur", status: 500 }
    }
}

// envoie la fin de partie par déconnexion à tous ceux qui la suivent
async function broadcastGameState(code) {
    const game = await repository.getDetailsGameByCode(code)
    if (!game) return
    if (game.state === "finished") {
        presence.clearGame(game.id)
        stopClock(game.id)
    }
    const sharedState = toState(game, null)
    // chaque client garde sa propre couleur
    delete sharedState.color
    getIO().to(`game:${game.id}`).emit("game:state", sharedState)
}

// fonction pour s'assurer que socket.io a été initialisé
export function getIO() {
    if (!io) {
        throw new Error("Socket.IO n'est pas initialisé")
    }

    return io
}


export default attachRealtime