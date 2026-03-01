const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

// Datenbank Datei
const DB_FILE = path.join(__dirname, 'database.json');

// Lade oder erstelle Datenbank
let users = {};
if (fs.existsSync(DB_FILE)) {
    try {
        const raw = fs.readFileSync(DB_FILE, { encoding: 'utf8' }).trim();
        users = raw ? JSON.parse(raw) : {};
    } catch (e) {
        console.error('Fehler beim Laden der Datenbank, initialisiere neu:', e);
        users = {};
        // Falls die Datei beschädigt ist, überschreiben wir sie mit einer sauberen Struktur
        try { saveDB(); } catch (err) { console.error('Fehler beim Schreiben der neuen DB:', err); }
    }
} else {
    // Datei existiert nicht, lege sie atomar an
    try { saveDB(); } catch (err) { console.error('Fehler beim Anlegen der DB-Datei:', err); }
}

function saveDB() {
    // Atomare Speicherung: in temporäre Datei schreiben und dann umbenennen
    const tmpFile = DB_FILE + '.tmp';
    const data = JSON.stringify(users, null, 2);
    fs.writeFileSync(tmpFile, data, { encoding: 'utf8' });
    try {
        fs.renameSync(tmpFile, DB_FILE);
    } catch (e) {
        // Auf manchen Filesystemen (z.B. Windows) kann renameSync fehlschlagen,
        // dann versuchen wir ein Fallback: Datei kopieren und tmp löschen.
        try {
            fs.copyFileSync(tmpFile, DB_FILE);
            fs.unlinkSync(tmpFile);
        } catch (copyErr) {
            console.error('Fehler beim atomaren Schreiben der DB:', copyErr);
            throw copyErr;
        }
    }
}

let arenas = {};
let activeSockets = {}; // Map socket.id -> username

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);
    let loginTime = 0;

    // --- AUTHENTIFIZIERUNG ---
    
    socket.on('register', ({ user, pass }) => {
        if (users[user]) {
            socket.emit('authFail', 'Name vergeben!');
        } else {
            users[user] = { 
                password: pass, 
                wins: 0, 
                losses: 0, 
                playTime: 0 
            };
            saveDB();
            // Automatisch einloggen
            activeSockets[socket.id] = user;
            loginTime = Date.now();
            socket.emit('authSuccess', { user });
        }
    });

    socket.on('login', ({ user, pass }) => {
        if (users[user] && users[user].password === pass) {
            activeSockets[socket.id] = user;
            loginTime = Date.now();
            socket.emit('authSuccess', { user });
        } else {
            socket.emit('authFail', 'Falsche Daten!');
        }
    });

    socket.on('changePassword', ({ user, oldPass, newPass }) => {
        if (users[user] && users[user].password === oldPass) {
            users[user].password = newPass;
            saveDB();
            socket.emit('passwordChanged', { success: true });
        } else {
            socket.emit('passwordChanged', { success: false, msg: 'Altes Passwort falsch!' });
        }
    });

    socket.on('changeUsername', ({ oldUser, newUser }) => {
        if (!users[oldUser]) return socket.emit('usernameChanged', { success: false, msg: 'Fehler: Nicht gefunden!' });
        if (users[newUser]) return socket.emit('usernameChanged', { success: false, msg: 'Name bereits vergeben!' });

        // Daten übertragen
        users[newUser] = users[oldUser];
        delete users[oldUser];

        // Aktive Sitzungen aktualisieren
        for (const id in activeSockets) {
            if (activeSockets[id] === oldUser) activeSockets[id] = newUser;
        }

        saveDB();
        socket.emit('usernameChanged', { success: true, newUser });
    });

    // --- LEADERBOARD ---

    socket.on('getLeaderboard', () => {
        updatePlayTime(socket.id, loginTime);
        if(activeSockets[socket.id]) loginTime = Date.now(); 

        const sortedUsers = Object.entries(users)
            .map(([name, data]) => ({ username: name, ...data }))
            .sort((a, b) => b.wins - a.wins)
            .slice(0, 10);

        socket.emit('leaderboardData', sortedUsers);
    });

    // --- ZUSCHAUER MODUS ---

    socket.on('sendReaction', ({ room, emoji }) => {
        io.to(room).emit('reactionReceived', { emoji, from: activeSockets[socket.id] || "Zuschauer" });
    });

    socket.on('getActiveRooms', () => {
        const list = [];
        for (const [code, arena] of Object.entries(arenas)) {
            if (arena.players.length === 2 || arena.isAI) {
                const p2Name = arena.isAI ? "KI 🤖" : (activeSockets[arena.players[1]] || "Gast");
                list.push({
                    code,
                    p1: activeSockets[arena.players[0]] || "Gast",
                    p2: p2Name
                });
            }
        }
        socket.emit('activeRoomsList', list);
    });

    socket.on('joinSpectator', (code) => {
        if (arenas[code]) {
            socket.join(code);
            socket.currentRoom = code;
            socket.emit('spectatorJoined', { code });
            broadcastSpectatorCount(code);
        }
    });

    // --- KI ROOMS (Damit man zuschauen kann) ---
    socket.on('startAIRoom', () => {
        const roomCode = "AI-" + Math.floor(1000 + Math.random() * 9000);
        socket.join(roomCode);
        arenas[roomCode] = { 
            players: [socket.id], 
            scores: { [socket.id]: 0, 'bot': 0 }, 
            choices: {}, 
            isAI: true 
        };
        socket.emit('aiRoomCreated', roomCode);
    });

    socket.on('reportAIResult', (data) => {
        // Leite das Ergebnis an alle Zuschauer im Raum weiter
        if (arenas[data.room]) {
            socket.to(data.room).emit('ergebnis', data);
        }
    });

    socket.on('joinArena', (data) => {
        let roomCode = data.code;
        if (data.type === 'random') {
            roomCode = Object.keys(arenas).find(c => arenas[c].players.length === 1 && !arenas[c].isAI) || Math.floor(1000 + Math.random() * 9000).toString();
        }

        socket.join(roomCode);
        socket.currentRoom = roomCode;
        if (!arenas[roomCode]) {
            arenas[roomCode] = { players: [], scores: {}, choices: {}, round: 1 };
        }

        if (arenas[roomCode].players.length < 2) {
            arenas[roomCode].players.push(socket.id);
            arenas[roomCode].scores[socket.id] = 0;
            socket.emit('roomJoined', { code: roomCode });
        }

        if (arenas[roomCode].players.length === 2) {
            io.to(roomCode).emit('startBattle');
        }
        broadcastSpectatorCount(roomCode);
    });

    socket.on('wahlTreffen', (data) => {
        const { wahl, room } = data;
        const arena = arenas[room];

        if (arena && arena.players.includes(socket.id)) {
            arena.choices[socket.id] = wahl;

            if (Object.keys(arena.choices).length === 2) {
                const p1 = arena.players[0];
                const p2 = arena.players[1];
                const winner = getWinner(arena.choices[p1], arena.choices[p2]);

                if (winner === "p1") arena.scores[p1]++;
                else if (winner === "p2") arena.scores[p2]++;

                // Update Stats in DB
                updateStats(p1, winner === "p1", winner === "p2");
                updateStats(p2, winner === "p2", winner === "p1");

                io.to(room).emit('ergebnis', {
                    player1: { id: p1, wahl: arena.choices[p1], score: arena.scores[p1] },
                    player2: { id: p2, wahl: arena.choices[p2], score: arena.scores[p2] },
                    roundWinner: winner === "draw" ? null : (winner === "p1" ? p1 : p2)
                });

                arena.choices = {};
                if (arena.scores[p1] === 2 || arena.scores[p2] === 2) {
                    io.to(room).emit('gameOver', arena.scores[p1] === 2 ? p1 : p2);
                    delete arenas[room];
                }
            }
        }
    });

    socket.on('leaveRoom', (room) => {
        socket.leave(room);
        socket.currentRoom = null;
        if (arenas[room]) {
            arenas[room].players = arenas[room].players.filter(id => id !== socket.id);
            if (arenas[room].players.length === 0 || arenas[room].isAI) {
                delete arenas[room];
            }
        }
        broadcastSpectatorCount(room);
    });

    socket.on('disconnect', () => {
        updatePlayTime(socket.id, loginTime);
        delete activeSockets[socket.id];
        
        if (socket.currentRoom) {
            broadcastSpectatorCount(socket.currentRoom);
        }

        // Aufräumen von Räumen bei Disconnect
        for (const [code, arena] of Object.entries(arenas)) {
            if (arena.players.includes(socket.id)) {
                arena.players = arena.players.filter(id => id !== socket.id);
                if (arena.players.length === 0) {
                    delete arenas[code];
                }
            }
        }
    });
});

async function broadcastSpectatorCount(room) {
    if (!arenas[room]) return;
    const sockets = await io.in(room).fetchSockets();
    // Spectators = Total connections - Players
    const playersCount = arenas[room].players.length;
    const spectatorCount = Math.max(0, sockets.length - playersCount);
    io.to(room).emit('spectatorCount', spectatorCount);
}

function getWinner(w1, w2) {
    if (w1 === w2) return "draw";
    if ((w1 === '🪨' && w2 === '✂️') || (w1 === '📜' && w2 === '🪨') || (w1 === '✂️' && w2 === '📜')) return "p1";
    return "p2";
}

function updateStats(socketId, isWin, isLoss) {
    const username = activeSockets[socketId];
    if (username && users[username]) {
        if (isWin) users[username].wins++;
        if (isLoss) users[username].losses++;
        saveDB();
    }
}

function updatePlayTime(socketId, loginTime) {
    const username = activeSockets[socketId];
    if (username && users[username] && loginTime > 0) {
        const sessionSeconds = (Date.now() - loginTime) / 1000;
        users[username].playTime += sessionSeconds;
        saveDB();
    }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`Server läuft!✔️`));