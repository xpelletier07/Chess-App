// Requêtes SQL liées aux parties.
// Dans les requêtes, $1, $2... sont remplacés de façon sécuritaire par les valeurs du tableau.

import { pool } from "./db.js"
import { calculateGameRatings } from "./elo.js"
import { getClock, turnFromFen, INITIAL_CLOCK_MS } from "../utils/clock.js"

// ---------- Cotes Elo ----------
// Met à jour users.elo des deux joueurs à la fin d'une partie; winnerId null = nulle.
// db peut être le pool ou un client de transaction.
async function updateEloForGame(db, player1Id, player2Id, winnerId) {
    // for update : bloque les deux joueurs pendant le calcul (dans une transaction)
    const { rows } = await db.query(
        "select id, elo from users where id = any($1) order by id for update",
        [[player1Id, player2Id]]
    )
    // on retrouve chaque joueur, car la requête les trie par id
    const player1 = rows.find((u) => Number(u.id) === Number(player1Id))
    const player2 = rows.find((u) => Number(u.id) === Number(player2Id))
    // s'il manque un joueur, on ne change aucune cote
    if (!player1 || !player2) return
    // le calcul des nouvelles cotes est dans elo.js
    const { elo1, elo2 } = calculateGameRatings(player1, player2, winnerId)
    // enregistre les deux nouvelles cotes
    await db.query("update users set elo = $1 where id = $2", [elo1, player1.id])
    await db.query("update users set elo = $1 where id = $2", [elo2, player2.id])
}

// ---------- Création et consultation ----------
// logique pour créer une nouvelle partie
export async function createGame(code, creatorId) {
    // une seule requête crée la partie (game) et son plateau (game_details)
    const { rows } = await pool.query(`with g as (
            insert into game (creator_id, code) values ($2, $1) returning id
        )
        insert into game_details (game_id) select id from g returning game_id`, [code, creatorId])
    return rows[0]
}

// recherche simple dans la table game, sans les détails
// check si la game avec un code X existe, sinon retourne undefined
export async function findGameByCode(code) {
    const { rows } = await pool.query('select * from game where code = $1', [code])
    return rows[0]
}

// infos du salon d'attente : game + pseudos des deux joueurs
// left join : le salon s'affiche même sans deuxième joueur
export async function getLobbyInfo(code) {
    const { rows } = await pool.query(`select g.id, g.code, g.creator_id, g.joiner_id, g.state,
            creator.username as creator_username,
            joiner.username as joiner_username
        from game g
        join users creator on creator.id = g.creator_id
        left join users joiner on joiner.id = g.joiner_id
        where g.code = $1`, [code])
    return rows[0]
}

// retourne la game avec ses détails et le dernier résultat enregistré, à partir du code
// left join lateral : ajoute seulement la plus récente entrée de l'historique
export async function getDetailsGameByCode(code) {
    const { rows } = await pool.query(`select g.id, g.code, g.creator_id, g.joiner_id, g.state,
            d.pgn, d.fen, d.move_count, d.result,
            d.white_ms, d.black_ms, d.turn_started_at,
            cu.username as creator_username, ju.username as joiner_username,
            h.winner_id as last_winner_id, h.ended_by as last_ended_by
        from game g
        join game_details d on d.game_id = g.id
        join users cu on cu.id = g.creator_id
        left join users ju on ju.id = g.joiner_id
        left join lateral (
            select winner_id, ended_by
            from history_games
            where game_id = g.id
            order by id desc
            limit 1
        ) h on true
        where g.code = $1`, [code])
    return rows[0]
}

// ---------- Déroulement de la partie ----------

// sauvegarde le pgn, le fen, le résultat et la pendule après un coup, et incrémente move_count
// move_count sert aussi de numéro de version pour le client
// clock : { whiteMs, blackMs, turnStartedAt } (turnStartedAt null = pendule arrêtée)
// moveCount : version lue avant le coup; si elle a changé entre-temps (autre coup, fin au temps),
// rien n'est enregistré et la fonction retourne false
export async function saveMove(game_id, pgn, fen, result, clock, moveCount) {
    const { rowCount } = await pool.query(`update game_details
        set pgn = $2, fen = $3, result = $4, move_count = move_count + 1,
            white_ms = $5, black_ms = $6, turn_started_at = $7
        where game_id = $1 and move_count = $8
          and exists (select 1 from game where id = $1 and state = 'en cours')`,
        [game_id, pgn, fen, result, clock.whiteMs, clock.blackMs, clock.turnStartedAt, moveCount])
    return rowCount === 1
}

// change l'état de la game ('lobby' | 'en cours' | 'finished')
export async function setGameState(game_id, state) {
    await pool.query('update game set state = $2 where id = $1', [game_id, state])
}

// démarre la partie : seul le créateur peut le faire, avec un adversaire, à partir du salon
// la pendule des blancs commence à tourner (5 minutes chacun)
// retourne undefined si une de ces conditions n'est pas respectée
export async function startGame(code, creatorId, now = Date.now()) {
    const { rows } = await pool.query(
        `with g as (
            update game
            set state = 'en cours'
            where code = $1
              and creator_id = $2
              and joiner_id is not null
              and state = 'lobby'
            returning id, creator_id, joiner_id, code, state
         ), d as (
            update game_details
            set white_ms = $4, black_ms = $4, turn_started_at = $3
            where game_id in (select id from g)
            returning game_id, fen, white_ms, black_ms, turn_started_at
         )
         select g.*, d.fen, d.white_ms, d.black_ms, d.turn_started_at
         from g join d on d.game_id = g.id`,
        [code, creatorId, now, INITIAL_CLOCK_MS]
    )
    return rows[0]
}

// ---------- Déconnexion et reconnexion ----------
// Partie en cours que le joueur peut reprendre : après 60 s d'absence, elle n'est plus « en cours »
// utilisée par l'événement socket game:active
export async function findActiveGame(playerId) {
    // le joueur peut être le créateur ou le deuxième joueur;
    // s'il y a plusieurs parties, on prend la plus récente
    const { rows } = await pool.query(
        `select id, code, creator_id, joiner_id, state
         from game
         where state = 'en cours' and (creator_id = $1 or joiner_id = $1)
         order by id desc
         limit 1`,
        [playerId]
    )
    return rows[0]
}

// toutes les parties en cours, pour relancer les comptes à rebours au démarrage
// les comptes à rebours sont en mémoire : ils sont perdus si le serveur redémarre
export async function findOngoingGames() {
    const { rows } = await pool.query(
        `select g.id, g.code, g.creator_id, g.joiner_id, g.state,
                d.fen, d.white_ms, d.black_ms, d.turn_started_at
         from game g
         join game_details d on d.game_id = g.id
         where g.state = 'en cours'`
    )
    return rows
}

// ---------- Pendule ----------
// ajoute les colonnes de la pendule à une base créée avant cette fonctionnalité
// (db.sql n'est exécuté qu'à la création du volume PostgreSQL)
export async function ensureClockColumns() {
    await pool.query(`alter table game_details
        add column if not exists white_ms integer not null default ${INITIAL_CLOCK_MS},
        add column if not exists black_ms integer not null default ${INITIAL_CLOCK_MS},
        add column if not exists turn_started_at bigint`)
}

// fin de partie au temps : le joueur qui a le trait a épuisé ses 5 minutes et perd
// retourne { game, winnerId } si réussi, sinon { error, status, remainingMs? }
export async function timeoutGame(code, now = Date.now()) {
    const client = await pool.connect()
    try {
        await client.query("begin")
        // for update : verrouille la partie ET son plateau, un coup simultané attend la fin de la transaction
        const { rows } = await client.query(
            `select g.id, g.creator_id, g.joiner_id, g.state,
                    d.fen, d.white_ms, d.black_ms, d.turn_started_at
             from game g
             join game_details d on d.game_id = g.id
             where g.code = $1
             for update`,
            [code]
        )
        const game = rows[0]
        if (!game) {
            await client.query("rollback")
            return { error: "Partie introuvable", status: 404 }
        }
        if (game.state !== "en cours") {
            await client.query("rollback")
            return { error: "Partie non active", status: 409 }
        }

        // le temps est recalculé ici : un coup joué juste avant a pu remettre la pendule à jour
        const clock = getClock(game, now)
        const loserColor = turnFromFen(game.fen)
        const remainingMs = loserColor === "w" ? clock.white : clock.black
        if (remainingMs > 0) {
            await client.query("rollback")
            return { error: "Le temps n'est pas écoulé", status: 409, remainingMs }
        }

        const loserId = loserColor === "w" ? game.creator_id : game.joiner_id
        const winnerId = loserColor === "w" ? game.joiner_id : game.creator_id
        await client.query(
            `insert into history_games
                (game_id, player1_id, player2_id, winner_id, result, ended_by)
             values ($1, $2, $3, $4, 'Victoire', 'timeout')`,
            [game.id, game.creator_id, game.joiner_id, winnerId]
        )
        await client.query("update game set state = 'finished' where id = $1", [game.id])
        // arrête la pendule; move_count + 1 : nouvelle version, et un coup en attente sera refusé
        await client.query(
            `update game_details
             set white_ms = $2, black_ms = $3, turn_started_at = null,
                 result = $4, move_count = move_count + 1
             where game_id = $1`,
            [game.id, clock.white, clock.black, loserColor === "w" ? "black" : "white"]
        )
        await updateEloForGame(client, game.creator_id, game.joiner_id, winnerId)
        await client.query("commit")
        return { game: { id: game.id, loserId, winnerId }, winnerId }
    } catch (error) {
        await client.query("rollback")
        throw error
    } finally {
        client.release()
    }
}

// ---------- Fin de partie et historique ----------

// abandon : par le bouton, ou après une déconnexion de plus de 60 s
// retourne { game, message } si réussi, sinon { error, status }
export async function forfeitGame(code, playerId) {
    // une seule connexion pour toute la transaction : tout réussit, ou rien ne change
    const client = await pool.connect()

    try {
        await client.query("begin")
        // for update : empêche de terminer la même partie deux fois en même temps
        const { rows } = await client.query(
            `select id, creator_id, joiner_id, state
             from game
             where code = $1
             for update`,
            [code]
        )
        const game = rows[0]

        // code inconnu
        if (!game) {
            await client.query("rollback")
            return { error: "Partie introuvable", status: 404 }
        }

        // les deux joueurs de la partie
        const players = [Number(game.creator_id), Number(game.joiner_id)]
        // refus si la partie n'est pas en cours ou si la personne n'y joue pas
        if (game.state !== "en cours" || !players.includes(Number(playerId))) {
            await client.query("rollback")
            return { error: "Vous ne pouvez pas abandonner cette partie", status: 409 }
        }

        // le gagnant est l'autre joueur
        const winnerId = players.find((id) => id !== Number(playerId))
        // ajoute l'abandon à l'historique
        const { rows: historyRows } = await client.query(
            `insert into history_games
                (game_id, player1_id, player2_id, winner_id, result, ended_by)
             values ($1, $2, $3, $4, 'Abandon', 'forfeit')
             returning id, game_id, player1_id, player2_id, winner_id, result, ended_by, created_at`,
            [game.id, game.creator_id, game.joiner_id, winnerId]
        )
        // ferme la partie, puis met à jour les cotes
        await client.query("update game set state = 'finished' where id = $1", [game.id])
        await updateEloForGame(client, game.creator_id, game.joiner_id, winnerId)
        // confirme tous les changements
        await client.query("commit")

        return {
            game: historyRows[0],
            message: "La partie a été enregistrée comme un abandon."
        }
    // en cas d'erreur, on annule tout
    } catch (error) {
        await client.query("rollback")
        throw error
    // la connexion est toujours libérée
    } finally {
        client.release()
    }
}

// ajoute un résultat à l'historique (mat, nulle, etc.)
export async function createGameResult(result, endedBy, winnerId = null, player1Id = null, player2Id = null, gameId = null) {
    const { rows } = await pool.query(
        `insert into history_games (winner_id, result, ended_by, player1_id, player2_id, game_id)
         values ($1, $2, $3, $4, $5, $6)
         returning id, game_id, result, ended_by, player1_id, player2_id, created_at`,
        [winnerId, result, endedBy, player1Id, player2Id, gameId]
    )
    // les cotes changent seulement si les deux joueurs sont connus
    if (player1Id != null && player2Id != null) {
        await updateEloForGame(pool, player1Id, player2Id, winnerId)
    }
    return rows[0]
}

// historique d'un joueur, de la partie la plus récente à la plus ancienne
export async function findHistoryGames(playerId) {
    // la requête ajoute :
    // - player_game_number : numéro de la partie pour ce joueur (1 = la plus ancienne)
    // - player_outcome : Victoire, Défaite ou Nulle du point de vue du joueur
    // - les noms des deux joueurs
    const { rows } = await pool.query(
    `select history_games.*,
        row_number() over (order by history_games.created_at asc, history_games.id asc) as player_game_number,
                case
                    when history_games.result = 'Abandon' and history_games.winner_id = $1 then 'Victoire'
                    when history_games.result = 'Abandon' and history_games.winner_id is not null then 'Défaite'
                    when history_games.result = 'Victoire' and history_games.winner_id = $1 then 'Victoire'
                    when history_games.result = 'Victoire' and history_games.winner_id is not null then 'Défaite'
                    when history_games.result = 'Nulle' then 'Nulle'
                    else null
                end as player_outcome,
                player1.username as player1_name,
                player2.username as player2_name
         from history_games
         left join users as player1 on player1.id = history_games.player1_id
         left join users as player2 on player2.id = history_games.player2_id
         where history_games.player1_id = $1
            or history_games.player2_id = $1
         order by history_games.created_at desc`
        , [playerId]
    )
    return rows
}


// ---------- Rejoindre une partie ----------
// retourne { game } si réussi, sinon { error, status }
export async function joinGame(code, playerId) {
    // Une connexion réservée permet de verrouiller et modifier la ligne dans une seule transaction.
    const client = await pool.connect()

    try {
        await client.query("begin")
        // Sérialise les demandes concurrentes: la deuxième requête attend puis voit l'état modifié par la première.
        const { rows } = await client.query(
            `select id, creator_id, joiner_id, state
             from game
             where code = $1
             for update`,
            [code]
        )
        const game = rows[0]

        // Fournit une réponse métier claire si le code ne correspond à aucune partie.
        if (!game) {
            await client.query("rollback")
            return { error: "Partie introuvable", status: 404 }
        }
        // Un lobby déjà lancé ou rempli ne peut pas accueillir un autre joueur.
        if (game.state !== "lobby" || game.joiner_id != null) {
            await client.query("rollback")
            return { error: "Cette partie n'accepte plus de joueur", status: 409 }
        }
        // Le créateur ne peut pas jouer contre lui-même.
        if (Number(game.creator_id) === Number(playerId)) {
            await client.query("rollback")
            return { error: "Impossible de rejoindre votre propre partie", status: 409 }
        }

        // L'arrivée du second joueur fait passer la partie du lobby à l'état en cours.
           const { rows: updatedRows } = await client.query(
            `update game
               set joiner_id = $1
             where id = $2
             returning id, creator_id, joiner_id, code, state`,
            [playerId, game.id]
        )
        await client.query("commit")
        return { game: updatedRows[0] }
    } catch (error) {
        // Annule l'affectation du joueur si une étape de la transaction échoue.
        await client.query("rollback")
        throw error
    } finally {
        // Libère la connexion réservée, y compris en cas de retour anticipé.
        client.release()
    }
}

// ---------- Autres ----------
// change l'état d'une partie; même rôle que setGameState, avec les paramètres inversés
export async function changeGameState(newState, gameId) {
    await pool.query('update game set state = $1 where id = $2', [newState, gameId])
}

// parties en direct affichées sur l'accueil (ni en salon, ni terminées)
export async function getAllGames() {
    // les JOIN doivent venir avant le WHERE
    const { rows } = await pool.query(`
        SELECT creator.username AS creator_name, joiner.username AS joiner_name, game.code, game.state, game.creator_id, game.joiner_id
        FROM game
        LEFT JOIN users creator ON creator.id = game.creator_id
        LEFT JOIN users joiner ON joiner.id = game.joiner_id
        WHERE game.state NOT IN ('finished', 'lobby')`
    )
    return rows
}