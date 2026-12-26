# Wapier Backend

Backend Node.js/Express pour **Wapier** (prêt pour **Render** via `render.yaml`) :

- Synchronisation et tri IA des PDF WhatsApp (Baileys + **sessions persistantes dans Cloudflare D1** pour survivre aux redémarrages/veilles de Render)
- Cache texte PDF dans Cloudflare D1 + transcription audio multilingue
- Module **Révision IA** (`/api/study/*`) : vérification des chapitres, plan de révision, exercices interactifs (QCM & ouverts), correction IA et fiche PDF téléchargeable
- Cascade IA 100 % gratuite : **Groq → Gemini Flash → Cloudflare Workers AI → OpenRouter `:free`**

## Déploiement sur Render

1. Connectez le dépôt privé `Konvelbo/wapier-backend` sur [dashboard.render.com](https://dashboard.render.com) (Blueprint `render.yaml` ou Web Service Node).
2. Configurez les variables d'environnement secrètes listées dans `.env.example` (`CLERK_*`, `CLOUDFLARE_*`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`).
3. Vérifiez `GET /api/health` → `{ "status": "ok", "studyEnabled": true }`.
