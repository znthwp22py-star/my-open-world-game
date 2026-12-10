const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS_DEFAULT = 20;
const STALE_TIMEOUT_MS = 25000;

const ROOT_DIR = __dirname;
const INDEX_HTML_PATH = path.join(ROOT_DIR, 'index.html');
const PUBLIC_DIR_PATH = path.join(ROOT_DIR, 'public');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST'] }));
app.use(express.json());

// Раздача статических файлов из корня проекта и из public (если папка существует)
app.use(express.static(ROOT_DIR, { index: false }));
if (fs.existsSync(PUBLIC_DIR_PATH) && fs.statSync(PUBLIC_DIR_PATH).isDirectory()) {
  app.use(express.static(PUBLIC_DIR_PATH, { index: false }));
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'vice-city-3d-server',
    hasIndexHtml: fs.existsSync(INDEX_HTML_PATH),
    timestamp: Date.now()
  });
});

app.get('/', (_req, res) => {
  if (fs.existsSync(INDEX_HTML_PATH)) {
    res.sendFile(INDEX_HTML_PATH);
  } else {
    res.status(404).send('index.html not found in project root.');
  }
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingInterval: 10000,
  pingTimeout: 10000
});

const rooms = new Map();

function sanitizeNick(raw) {
  const clean = String(raw || '').replace(/<[^>]*>/g, '').trim().slice(0, 16);
  return clean || 'Игрок';
}

function sanitizeText(raw) {
  return String(raw || '').replace(/<[^>]*>/g, '').trim().slice(0, 140);
}

function createInitialCars() {
  const list = [];
  for (let i = 0; i < 20; i++) {
    list.push({
      id: 'car_' + i,
      driverId: null,
      x: 0,
      y: 0,
      z: -140 + i * 28,
      yaw: i % 2 === 0 ? 0 : Math.PI
    });
  }
  return list;
}

function createRoom(roomId, maxPlayers = MAX_PLAYERS_DEFAULT) {
  const cap = Math.max(2, Math.min(20, Number(maxPlayers) || MAX_PLAYERS_DEFAULT));
  const room = {
    id: roomId,
    maxPlayers: cap,
    players: new Map(),
    cars: createInitialCars(),
    worldEvent: {
      title: 'Общий заезд по ночному проспекту',
      x: 250,
      z: 150,
      reward: 300
    }
  };
  rooms.set(roomId, room);
  return room;
}

function getOrCreateDefaultRoom() {
  if (rooms.size === 0) {
    createRoom('ROOM-1', MAX_PLAYERS_DEFAULT);
  }
  return rooms.values().next().value;
}

function listRoomsSummary() {
  const out = [];
  for (const [id, r] of rooms.entries()) {
    out.push({
      id,
      count: r.players.size,
      maxPlayers: r.maxPlayers
    });
  }
  return out;
}

function listPlayersSummary(room) {
  const arr = [];
  for (const p of room.players.values()) {
    arr.push({
      id: p.id,
      nick: p.nick,
      outfit: p.outfit,
      carId: p.carId
    });
  }
  return arr;
}

function removePlayerFromRoom(socket, roomId) {
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) return;

  const p = room.players.get(socket.id);
  if (p && p.carId) {
    const car = room.cars.find(c => c.id === p.carId);
    if (car && car.driverId === socket.id) {
      car.driverId = null;
    }
  }

  room.players.delete(socket.id);
  socket.leave(roomId);
  socket.data.roomId = null;

  socket.to(roomId).emit('player:left', { id: socket.id });
  io.to(roomId).emit('room:players', listPlayersSummary(room));

  if (room.players.size === 0 && roomId !== 'ROOM-1') {
    rooms.delete(roomId);
  }
  io.emit('rooms:list', listRoomsSummary());
}

io.on('connection', (socket) => {
  socket.data.nick = 'Игрок_' + socket.id.slice(0, 4);
  socket.data.outfit = 0;
  socket.data.roomId = null;
  socket.data.lastSeen = Date.now();

  socket.on('auth:hello', (payload = {}) => {
    socket.data.lastSeen = Date.now();
    socket.data.nick = sanitizeNick(payload.nick) || socket.data.nick;
    socket.data.outfit = Math.max(0, Math.min(10, Number(payload.outfit) || 0));

    const curRoomId = socket.data.roomId;
    if (curRoomId && rooms.has(curRoomId)) {
      const room = rooms.get(curRoomId);
      const p = room.players.get(socket.id);
      if (p) {
        p.nick = socket.data.nick;
        p.outfit = socket.data.outfit;
      }
      io.to(curRoomId).emit('room:players', listPlayersSummary(room));
    }
  });

  socket.on('rooms:list', () => {
    socket.data.lastSeen = Date.now();
    if (rooms.size === 0) createRoom('ROOM-1', MAX_PLAYERS_DEFAULT);
    socket.emit('rooms:list', listRoomsSummary());
  });

  socket.on('room:create', (payload = {}) => {
    socket.data.lastSeen = Date.now();
    if (socket.data.roomId) {
      removePlayerFromRoom(socket, socket.data.roomId);
    }

    const nick = sanitizeNick(payload.nick) || socket.data.nick;
    const outfit = Math.max(0, Math.min(10, Number(payload.outfit) || 0));
    socket.data.nick = nick;
    socket.data.outfit = outfit;

    const customCode = String(payload.roomId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const roomId = customCode || ('ROOM-' + Math.floor(1000 + Math.random() * 9000));
    const room = createRoom(roomId, payload.maxPlayers || MAX_PLAYERS_DEFAULT);

    socket.join(roomId);
    socket.data.roomId = roomId;

    room.players.set(socket.id, {
      id: socket.id,
      nick,
      outfit,
      x: 0,
      y: 0,
      z: 12,
      yaw: 0,
      speed: 0,
      carId: null,
      lastSeen: Date.now()
    });

    socket.emit('room:joined', {
      roomId,
      maxPlayers: room.maxPlayers,
      players: listPlayersSummary(room),
      cars: room.cars,
      worldEvent: room.worldEvent
    });
    io.to(roomId).emit('room:players', listPlayersSummary(room));
    io.emit('rooms:list', listRoomsSummary());
  });

  socket.on('room:join', (payload = {}) => {
    socket.data.lastSeen = Date.now();
    const targetId = String(payload.roomId || '').trim() || 'ROOM-1';
    let room = rooms.get(targetId);
    if (!room) {
      room = targetId === 'ROOM-1' ? getOrCreateDefaultRoom() : createRoom(targetId, MAX_PLAYERS_DEFAULT);
    }

    if (room.players.size >= room.maxPlayers && !room.players.has(socket.id)) {
      socket.emit('net:error', { message: 'Комната заполнена (достигнут лимит игроков)' });
      return;
    }

    if (socket.data.roomId && socket.data.roomId !== room.id) {
      removePlayerFromRoom(socket, socket.data.roomId);
    }

    const nick = sanitizeNick(payload.nick) || socket.data.nick;
    const outfit = Math.max(0, Math.min(10, Number(payload.outfit) || 0));
    socket.data.nick = nick;
    socket.data.outfit = outfit;

    socket.join(room.id);
    socket.data.roomId = room.id;

    room.players.set(socket.id, {
      id: socket.id,
      nick,
      outfit,
      x: 0,
      y: 0,
      z: 12,
      yaw: 0,
      speed: 0,
      carId: null,
      lastSeen: Date.now()
    });

    socket.emit('room:joined', {
      roomId: room.id,
      maxPlayers: room.maxPlayers,
      players: listPlayersSummary(room),
      cars: room.cars,
      worldEvent: room.worldEvent
    });
    io.to(room.id).emit('room:players', listPlayersSummary(room));
    io.emit('rooms:list', listRoomsSummary());
  });

  socket.on('room:leave', () => {
    if (socket.data.roomId) {
      removePlayerFromRoom(socket, socket.data.roomId);
    }
  });

  socket.on('player:move', (st = {}) => {
    const now = Date.now();
    socket.data.lastSeen = now;
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    const x = Number.isFinite(Number(st.x)) ? Math.max(-6000, Math.min(6000, Number(st.x))) : p.x;
    const y = Number.isFinite(Number(st.y)) ? Math.max(-50, Math.min(500, Number(st.y))) : p.y;
    const z = Number.isFinite(Number(st.z)) ? Math.max(-6000, Math.min(6000, Number(st.z))) : p.z;
    const yaw = Number.isFinite(Number(st.yaw)) ? Number(st.yaw) : p.yaw;
    const speed = Number.isFinite(Number(st.speed)) ? Math.max(0, Math.min(5, Number(st.speed))) : 0;
    const outfit = typeof st.outfit === 'number' ? Math.max(0, Math.min(10, Math.floor(st.outfit))) : p.outfit;
    const carId = typeof st.carId === 'string' && st.carId ? st.carId.slice(0, 32) : null;

    p.x = x; p.y = y; p.z = z; p.yaw = yaw; p.speed = speed; p.outfit = outfit; p.carId = carId;
    p.lastSeen = now;

    if (carId) {
      const car = room.cars.find(c => c.id === carId);
      if (car && (!car.driverId || car.driverId === socket.id)) {
        car.driverId = socket.id;
        car.x = x; car.y = y; car.z = z; car.yaw = yaw;
        socket.to(roomId).emit('car:state', {
          id: car.id,
          driverId: socket.id,
          x: car.x,
          y: car.y,
          z: car.z,
          yaw: car.yaw
        });
      }
    }

    socket.to(roomId).emit('player:state', {
      id: socket.id,
      nick: p.nick,
      outfit: p.outfit,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      speed: p.speed,
      carId: p.carId
    });
  });

  socket.on('car:enter', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    const carId = String(payload.carId || '').slice(0, 32);
    const car = room.cars.find(c => c.id === carId);
    if (car && (!car.driverId || car.driverId === socket.id)) {
      car.driverId = socket.id;
      p.carId = car.id;
      io.to(roomId).emit('car:state', {
        id: car.id,
        driverId: socket.id,
        x: car.x,
        y: car.y,
        z: car.z,
        yaw: car.yaw
      });
      io.to(roomId).emit('room:players', listPlayersSummary(room));
    }
  });

  socket.on('car:exit', () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    if (p.carId) {
      const car = room.cars.find(c => c.id === p.carId);
      if (car && car.driverId === socket.id) {
        car.driverId = null;
        io.to(roomId).emit('car:state', {
          id: car.id,
          driverId: null,
          x: car.x,
          y: car.y,
          z: car.z,
          yaw: car.yaw
        });
      }
      p.carId = null;
    }
    io.to(roomId).emit('room:players', listPlayersSummary(room));
  });

  socket.on('chat:send', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    const text = sanitizeText(payload.text);
    if (!text) return;

    io.to(roomId).emit('chat:msg', {
      id: socket.id,
      nick: (p && p.nick) || socket.data.nick || 'Игрок',
      text,
      ts: Date.now()
    });
  });

  socket.on('event:complete', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;

    const reward = Math.max(50, Math.min(500, Number(payload.reward) || room.worldEvent.reward || 250));
    socket.emit('reward:grant', { amount: reward, reason: room.worldEvent.title });

    const spots = [
      { title: 'Общий заезд по ночному проспекту', x: 250, z: 150, reward: 300 },
      { title: 'Сбор в портовых доках', x: 350, z: 350, reward: 260 },
      { title: 'Встреча у аэропорта', x: -450, z: 350, reward: 320 },
      { title: 'Гонка у горного перевала', x: 450, z: -450, reward: 350 }
    ];
    const next = spots[Math.floor(Math.random() * spots.length)];
    room.worldEvent = next;
    io.to(roomId).emit('event:update', next);
  });

  socket.on('disconnect', () => {
    if (socket.data.roomId) {
      removePlayerFromRoom(socket, socket.data.roomId);
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    let changed = false;
    for (const [pid, p] of room.players.entries()) {
      if (now - (p.lastSeen || now) > STALE_TIMEOUT_MS) {
        if (p.carId) {
          const car = room.cars.find(c => c.id === p.carId);
          if (car && car.driverId === pid) car.driverId = null;
        }
        room.players.delete(pid);
        io.to(roomId).emit('player:left', { id: pid });
        changed = true;
      }
    }
    if (changed) {
      io.to(roomId).emit('room:players', listPlayersSummary(room));
      if (room.players.size === 0 && roomId !== 'ROOM-1') {
        rooms.delete(roomId);
      }
      io.emit('rooms:list', listRoomsSummary());
    }
  }
}, 5000);

server.listen(PORT, () => {
  createRoom('ROOM-1', MAX_PLAYERS_DEFAULT);
  console.log(`Vice City 3D game & Socket.IO server listening on port ${PORT}`);
});
