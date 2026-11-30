import "dotenv/config";
import express from "express";
import cors from "cors";
import chess from "chess.js";
import pg from "pg";
import apiRouter from "./routes/Router.js";
import attachRealtime, { resumeCountdowns } from "./realtime.js";
import { ensureClockColumns } from "./repository/repository.js";

const DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/chess_app";


const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// importation des routes
app.use("/api", apiRouter);

let game = new chess.Chess(); // À changer pour la bd

// Route de base
app.get("/", (req, res) => {
  res.json({ message: "Chess-App API en ligne" });
});

// Route de santé simple (utilisée par le CI / healthchecks)
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// affecte le serveur à une variable pour socket.io
const server = app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

// attacher socket.io au serveur (/socket.io)
attachRealtime(server)

// fin de partie par déconnexion et pendule : relance les comptes à rebours des parties déjà en cours
// (les colonnes de la pendule sont ajoutées d'abord si la base est plus ancienne)
ensureClockColumns().then(resumeCountdowns).catch((error) => {
  console.error("Impossible de relancer les comptes à rebours", error)
});