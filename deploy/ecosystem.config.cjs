// PM2: the chatbot as its own process next to the THBW backend, without
// Docker and without root (Docs/DEPLOYMENT.md, "Deployment with PM2").
//
//   pm2 start deploy/ecosystem.config.cjs     first start
//   pm2 restart thbw-chat                     after a data refresh or an update
//   pm2 logs thbw-chat                        server log (startup checks, errors)
//
// Paths default to ~/thbw-chat/{data,logs}; THBW_CHAT_HOME moves both,
// THBW_CHAT_PORT changes the port (both read when PM2 starts the app). Keys
// and the other settings are read from .env in the repository root
// (.env.production.example); the values below win over it.

const path = require("node:path");
const os = require("node:os");

const home = process.env.THBW_CHAT_HOME || path.join(os.homedir(), "thbw-chat");

module.exports = {
  apps: [
    {
      name: "thbw-chat",
      cwd: path.join(__dirname, ".."),
      script: "server/server.js",
      env: {
        NODE_ENV: "production",
        HOST: "127.0.0.1", // only the THBW backend on this machine talks to it
        PORT: process.env.THBW_CHAT_PORT || "5055", // THBW_CHAT_PORT if 5055 is taken; the THBW proxy's CHATBOT_URL must match
        DATA_DIR: path.join(home, "data", "current"), // symlink to the active release (scripts/refresh-data.sh)
        LOG_DIR: path.join(home, "logs"), // agent-log.jsonl: anonymous usage statistics (npm run stats)
      },
      // the data set is held in memory: about 500 MB after start
      max_memory_restart: "1500M",
      out_file: path.join(home, "logs", "server.out.log"),
      error_file: path.join(home, "logs", "server.err.log"),
      time: true,
      autorestart: true,
      restart_delay: 5000,
      kill_timeout: 5000,
    },
  ],
};
