// Tests du calcul de la pendule (fonctions pures, sans serveur ni base)
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { getClock, INITIAL_CLOCK_MS } from "../utils/clock.js"

const WHITE_TO_MOVE = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
const BLACK_TO_MOVE = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"

describe("getClock", () => {
    it("donne 5 minutes à chacun, pendule arrêtée avant le début", () => {
        const clock = getClock({ state: "lobby", fen: WHITE_TO_MOVE })
        assert.equal(INITIAL_CLOCK_MS, 300_000)
        assert.deepEqual(clock, { white: INITIAL_CLOCK_MS, black: INITIAL_CLOCK_MS, running: null })
    })

    it("retire le temps écoulé seulement au joueur qui a le trait", () => {
        // pg renvoie les bigint sous forme de texte
        const game = { state: "en cours", fen: BLACK_TO_MOVE, white_ms: 250_000, black_ms: 300_000, turn_started_at: "1000" }
        assert.deepEqual(getClock(game, 31_000), { white: 250_000, black: 270_000, running: "b" })
    })

    it("ne descend jamais sous zéro", () => {
        const game = { state: "en cours", fen: WHITE_TO_MOVE, white_ms: 1_000, black_ms: 1_000, turn_started_at: 0 }
        assert.equal(getClock(game, 999_999).white, 0)
    })

    it("est figée quand la partie est terminée", () => {
        const game = { state: "finished", fen: WHITE_TO_MOVE, white_ms: 0, black_ms: 12_000, turn_started_at: null }
        assert.deepEqual(getClock(game, Date.now()), { white: 0, black: 12_000, running: null })
    })
})
