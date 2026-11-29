// La pendule : chaque joueur dispose d'un temps total pour toute la partie.
// Le serveur fait autorité : le temps est calculé ici, à partir de la base, jamais par le navigateur.

// 5 minutes par joueur
export const INITIAL_CLOCK_MS = 5 * 60_000

// couleur qui a le trait, lue dans le FEN ('w' ou 'b')
export function turnFromFen(fen) {
    return fen?.split(" ")[1] === "b" ? "b" : "w"
}

// temps restant de chaque joueur (en ms) à l'instant now
// - white_ms / black_ms : temps restant enregistré au début du tour en cours
// - turn_started_at : moment (ms depuis 1970) où le tour en cours a commencé; null = pendule arrêtée
// running : couleur dont la pendule tourne, ou null (partie pas commencée ou terminée)
export function getClock(game, now = Date.now()) {
    const clock = {
        white: Number(game.white_ms ?? INITIAL_CLOCK_MS),
        black: Number(game.black_ms ?? INITIAL_CLOCK_MS),
        running: null
    }
    if (game.state !== "en cours" || game.turn_started_at == null) return clock

    clock.running = turnFromFen(game.fen)
    const side = clock.running === "w" ? "white" : "black"
    const elapsed = Math.max(0, now - Number(game.turn_started_at))
    clock[side] = Math.max(0, clock[side] - elapsed)
    return clock
}

// temps restant du joueur de cette couleur
export function remainingFor(clock, color) {
    return color === "w" ? clock.white : clock.black
}
