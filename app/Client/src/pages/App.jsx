// Page d'accueil : rejoindre ou créer une partie, et voir les parties en direct
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { API_BASE_URL, SERVER_URL } from '../config'
import { useState, useEffect} from "react";
import { io } from "socket.io-client";

// composant principal de la page
function App() {
  // token vient du contexte : il est déjà null si la session a expiré
  const { user, token, logout } = useAuth()
  // code tapé dans le champ « Rejoindre une partie »
  const [code, setCode] = useState('')
  // message d'erreur à afficher (null = aucune erreur)
  const [error, setError] = useState(null);
  // liste des parties en direct
  const [games, setGames] = useState([]);
  // permet de changer de page à partir du code
  const navigate = useNavigate()
  
  // ---------- Chargement de la page ----------
  // charge les parties en direct une seule fois, à l'ouverture de la page
  useEffect(() => {
    async function fetchGames() {
      try {
        // route publique : pas besoin de token
        const reponse = await fetch(`${API_BASE_URL}/games/allGames`, {
          method: 'GET',
        })
        const data = await reponse.json()
        // on met la liste à jour seulement si la requête a réussi
        if (reponse.ok) {
          setGames(data.games)
          console.log(data.games)
        }
      // par exemple : serveur impossible à joindre
      } catch (e) {
        setError(e.message)
      }
    }
    // un effet ne peut pas être async : on appelle donc la fonction ici
    fetchGames();
  }, []);

  // Reconnexion : si le joueur a une partie en cours, on l'y renvoie
  // cet effet est relancé si le token change (connexion ou déconnexion du compte)
  useEffect(() => {
    // un visiteur non connecté n'a aucune partie à reprendre
    if (!token) return
    // devient false si on quitte la page avant la réponse
    let active = true
    // ce socket sert seulement à poser la question, puis il est fermé
    const socket = io(SERVER_URL, { auth: { token } })
    // la question est posée dès que la connexion est établie
    socket.on('connect', () => {
      // le serveur répond avec la partie en cours du joueur, ou null
      socket.emit('game:active', (response) => {
        // réponse reçue : le socket n'est plus utile
        socket.disconnect()
        // replace : le bouton « retour » ne ramène pas à cette redirection
        if (active && response?.game) navigate(`/game/${response.game.code}`, { replace: true })
      })
    })
    // nettoyage quand on quitte la page
    return () => {
      active = false
      socket.disconnect()
    }
  }, [token, navigate])

  // ---------- Actions ----------
  // ferme la session du compte et retourne à la page de connexion
  function handleLogout() {
    logout();
    navigate("/login");
  }

  // rejoint la partie dont le code a été tapé
  async function join(event) {
    // empêche le formulaire de recharger la page
    event.preventDefault();
    // efface l'ancienne erreur
    setError(null);

    // enlève les espaces autour du code
    const gameCode = code.trim();
    // champ vide : inutile de contacter le serveur
    if (!gameCode) {
      setError('Veuillez entrer un code de partie.');
      return;
    }

    try {
      // le token indique au serveur quel joueur rejoint la partie
      const reponse = await fetch(`${API_BASE_URL}/games/join/${gameCode}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })

      const data = await reponse.json();
      // refus du serveur : partie introuvable ou pleine, par exemple
      if (!reponse.ok) {
        setError(data.error || 'Impossible de rejoindre la partie.');
        return;
      }

      // succès : on va au salon d'attente
      navigate(`/lobby/${data.game.code}`);
    } catch (e) {
      setError(e.message);
    }
  }

  // crée une nouvelle partie
  async function create(event) {
    event.preventDefault()
    try {
      // le serveur génère le code de la partie
      const reponse = await fetch(`${API_BASE_URL}/games/newGame`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      const data = await reponse.json()
      // le créateur attend son adversaire dans le salon
      if (reponse.ok) {
        navigate(`/lobby/${data.game.code}`)
      }
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <main className="section">
      <div className="container">
        {/* ---------- Barre du haut : titre, nom du joueur et menu ---------- */}
        <nav className="level mb-6">
          <div className="level-left">
            <h1 className="title is-3 mb-0">
              Échec et App {token ? `| ${user?.nom_utilisateur}` : ''}
            </h1>
          </div>
          {/* les boutons changent selon que le joueur est connecté ou non */}
          <div className="level-right">
            <div className="buttons">
              {token ? (
                <>
                  <Link className="button is-link is-light mr-2" to="/history">
                    <span className="icon"><i className="fas fa-history" /></span>
                    <span>Historique</span>
                  </Link>
                  {/* Point d'entrée vers le classement Elo depuis la page d'accueil. */}
                  <Link className="button is-link is-light mr-3" to="/classement">
                    Classement
                  </Link>
                  <button className="button is-danger is-light" onClick={handleLogout}>
                    Déconnexion
                  </button>
                </>
              ) : (
                <Link className="button is-primary is-light" to="/login">
                  Se connecter
                </Link>
              )}
            </div>
          </div>
        </nav>

        {/* message d'erreur, affiché seulement s'il y en a une */}
        {error && (
          <div className="notification is-danger is-light">{error}</div>
        )}

        {/* Deux choix exclusifs, côte à côte : on join OU on crée une partie. */}
        {/* cette section est réservée aux joueurs connectés */}
        {token && (
          <div className="columns is-vcentered is-centered">
            <div className="column is-5">
              <section className="box">
                <h2 className="title is-4">Rejoindre une partie</h2>
                <p className="subtitle is-6">Vous avez reçu un code de partie ?</p>
                {/* la touche Entrée et le bouton appellent join */}
                <form onSubmit={join}>
                  <div className="field">
                    <div className="control">
                      <input
                        className="input"
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        placeholder="Code de partie"
                        inputMode="numeric"
                      />
                    </div>
                  </div>
                  <div className="control">
                    <button type="submit" className="button is-light is-primary">Rejoindre la partie</button>
                  </div>
                </form>
              </section>
            </div>

            {/* séparateur entre les deux choix */}
            <div className="column is-narrow has-text-centered">
              <span className="tag is-medium">ou</span>
            </div>

            {/* création : le bouton appelle create */}
            <div className="column is-5">
              <section className="box">
                <h2 className="title is-4">Créer une nouvelle partie</h2>
                <p className="subtitle is-6">
                  Obtenir un code pour inviter un autre joueur de votre choix
                </p>
                <div className="control">
                  <button onClick={create} className="button is-light is-primary">
                    Obtenir son code
                  </button>
                </div>
              </section>
            </div>
          </div>
        )}

        {/* ---------- Parties en direct, visibles par tout le monde ---------- */}
        <section className="box mt-6">
          <h2 className="title is-4 mb-4">
            <span className="icon-text">
              <span className="icon has-text-danger"><i className="fas fa-circle fa-xs" /></span>
              <span>Parties en direct</span>
            </span>
          </h2>

          {/* un message si la liste est vide, sinon une carte par partie */}
          {games.length === 0 ? (
            <p className="has-text-grey has-text-centered py-5">
              Aucune partie en cours pour le moment.
            </p>
          ) : (
            <div className="columns is-multiline">
              {games.map((game) => {
                // vrai si l'utilisateur est l'un des deux joueurs de cette partie
                const isPlayer = user?.id === game.creator_id || user?.id === game.joiner_id
                return (
                  // le code est unique (la requête ne renvoie pas game.id)
                  <div key={game.code} className="column is-one-third-desktop is-half-tablet">
                    <div className="card" style={{ height: "100%", display: "flex", flexDirection: "column" }}>
                      {/* haut de la carte : code, état et noms des joueurs */}
                      <div className="card-content" style={{ flexGrow: 1 }}>
                        <div className="level is-mobile mb-3">
                          <div className="level-left">
                            <span className="tag is-light">#{game.code}</span>
                          </div>
                          <div className="level-right">
                            <span className="tag is-success is-light">{game.state}</span>
                          </div>
                        </div>

                        <p className="is-size-5 has-text-centered">
                          <span className="icon-text">
                            {/* far (regular) n'est pas gratuit pour les pièces : roi blanc = solid en gris clair */}
                            <span className="icon has-text-grey-lighter"><i className="fas fa-chess-king" /></span>
                            <strong>{game.creator_name}</strong>
                          </span>
                        </p>
                        <p className="has-text-grey is-size-7 has-text-centered my-1">VS</p>
                        <p className="is-size-5 has-text-centered">
                          <span className="icon-text">
                            <span className="icon"><i className="fas fa-chess-king" /></span>
                            <strong>{game.joiner_name || 'En attente'}</strong>
                          </span>
                        </p>
                      </div>

                      {/* un joueur revient à sa partie; les autres la regardent en spectateur */}
                      <footer className="card-footer">
                        <Link
                          to={`/game/${game.code}`}
                          className={`card-footer-item has-text-weight-semibold ${isPlayer ? 'has-text-success' : 'has-text-link'}`}
                        >
                          <span className="icon-text">
                            <span className="icon"><i className={`fas ${isPlayer ? 'fa-chess-board' : 'fa-eye'}`} /></span>
                            <span>{isPlayer ? 'Revenir à la partie' : 'Regarder'}</span>
                          </span>
                        </Link>
                      </footer>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

// utilisé par Routeur.jsx
export default App;
