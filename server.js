const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const WORLD_LIMIT = 5635;
const MAX_STEP_PER_TICK = 45;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingInterval: 10000,
  pingTimeout: 8000
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

// rooms: roomId -> { id, maxPlayers, players: Map<socketId, PlayerState>, cars: Map<carId, CarState>, worldEvent, lastRewardAt: Map }
const rooms = new Map();

function createInitialCars() {
  const list = [];
  for (let i = 0; i < 20; i++) {
    list.push({ id: `car_${i}`, driverId: null, x: 0, z: 0, yaw: 0 });
  }
  return list;
}

function getRoomsSummary() {
  const out = [];
  for (const r of rooms.values()) {
    out.push({
      id: r.id,
      count: r.players.size,
      maxPlayers: r.maxPlayers
    });
  }
  return out;
}

function getPlayersSummary(room) {
  const list = [];
  for (const p of room.players.values()) {
    list.push({
      id: p.id,
      nick: p.nick,
      outfit: p.outfit,
      carId: p.carId,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      speed: p.speed
    });
  }
  return list;
}

function cleanText(str, maxLen = 140) {
  if (typeof str !== 'string') return '';
  return str.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function clampCoord(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-WORLD_LIMIT, Math.min(WORLD_LIMIT, n));
}

function leaveCurrentRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  socket.leave(roomId);
  socket.data.roomId = null;
  if (!room) return;

  const prev = room.players.get(socket.id);
  if (prev && prev.carId) {
    const car = room.cars.get(prev.carId);
    if (car && car.driverId === socket.id) {
      car.driverId = null;
      io.to(roomId).emit('car:state', car);
    }
  }
  room.players.delete(socket.id);
  socket.to(roomId).emit('player:left', { id: socket.id });

  if (room.players.size === 0) {
    rooms.delete(roomId);
  } else {
    io.to(roomId).emit('room:players', getPlayersSummary(room));
  }
  io.emit('rooms:list', getRoomsSummary());
}

io.on('connection', socket => {
  socket.data.nick = `Игрок_${socket.id.slice(0, 4)}`;
  socket.data.outfit = 0;
  socket.data.roomId = null;
  socket.data.lastMsgAt = 0;

  socket.emit('rooms:list', getRoomsSummary());

  socket.on('auth:hello', payload => {
    if (!payload || typeof payload !== 'object') return;
    const nick = cleanText(payload.nick, 16);
    if (nick) socket.data.nick = nick;
    if (typeof payload.outfit === 'number' && Number.isFinite(payload.outfit)) {
      socket.data.outfit = Math.max(0, Math.min(10, Math.floor(payload.outfit)));
    }
  });

  socket.on('rooms:list', () => {
    socket.emit('rooms:list', getRoomsSummary());
  });

  socket.on('room:create', payload => {
    leaveCurrentRoom(socket);
    const rawLimit = payload && typeof payload.maxPlayers === 'number' ? payload.maxPlayers : 20;
    const maxPlayers = Math.max(2, Math.min(20, Math.floor(rawLimit)));
    if (payload && payload.nick) {
      const n = cleanText(payload.nick, 16);
      if (n) socket.data.nick = n;
    }
    const roomId = 'R-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    const carsMap = new Map();
    for (const c of createInitialCars()) carsMap.set(c.id, c);

    const room = {
      id: roomId,
      maxPlayers,
      players: new Map(),
      cars: carsMap,
      worldEvent: { title: 'Общий заезд по ночному проспекту', x: 250, z: 150, reward: 300 },
      lastRewardAt: new Map()
    };
    rooms.set(roomId, room);
    joinRoomById(socket, roomId);
  });

  socket.on('room:join', payload => {
    if (!payload || typeof payload.roomId !== 'string') return;
    const roomId = payload.roomId.trim().slice(0, 16);
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit('net:error', { message: 'Комната не найдена' });
      return;
    }
    if (room.players.size >= room.maxPlayers) {
      socket.emit('net:error', { message: 'Комната заполнена (достигнут лимит игроков)' });
      return;
    }
    if (payload.nick) {
      const n = cleanText(payload.nick, 16);
      if (n) socket.data.nick = n;
    }
    leaveCurrentRoom(socket);
    joinRoomById(socket, roomId);
  });

  function joinRoomById(sock, roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    sock.join(roomId);
    sock.data.roomId = roomId;

    const pState = {
      id: sock.id,
      nick: sock.data.nick,
      outfit: sock.data.outfit,
      x: 0,
      y: 0,
      z: 12,
      yaw: 0,
      speed: 0,
      carId: null,
      lastMoveAt: Date.now()
    };
    room.players.set(sock.id, pState);

    sock.emit('room:joined', {
      roomId: room.id,
      maxPlayers: room.maxPlayers,
      players: getPlayersSummary(room),
      cars: Array.from(room.cars.values()),
      worldEvent: room.worldEvent
    });
    io.to(roomId).emit('room:players', getPlayersSummary(room));
    io.emit('rooms:list', getRoomsSummary());
  }

  socket.on('room:leave', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('player:move', payload => {
    const roomId = socket.data.roomId;
    if (!roomId || !payload || typeof payload !== 'object') return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;

    const nx = clampCoord(payload.x);
    const ny = Math.max(-20, Math.min(200, Number.isFinite(Number(payload.y)) ? Number(payload.y) : 0));
    const nz = clampCoord(payload.z);

    // Защита от некорректных телепортов за один пакет
    const jumpDist = Math.hypot(nx - p.x, nz - p.z);
    if (jumpDist > MAX_STEP_PER_TICK) {
      return;
    }

    p.x = nx;
    p.y = ny;
    p.z = nz;
    p.yaw = Number.isFinite(Number(payload.yaw)) ? Number(payload.yaw) : p.yaw;
    p.speed = Math.max(0, Math.min(2, Number.isFinite(Number(payload.speed)) ? Number(payload.speed) : 0));
    if (typeof payload.outfit === 'number') {
      p.outfit = Math.max(0, Math.min(10, Math.floor(payload.outfit)));
    }
    p.lastMoveAt = Date.now();

    socket.to(roomId).emit('player:state', {
      id: p.id,
      nick: p.nick,
      outfit: p.outfit,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      speed: p.speed,
      carId: p.carId
    });

    if (p.carId && room.cars.has(p.carId)) {
      const car = room.cars.get(p.carId);
      if (car.driverId === socket.id) {
        car.x = p.x;
        car.z = p.z;
        car.yaw = p.yaw;
        socket.to(roomId).emit('car:state', car);
      }
    }
  });

  socket.on('car:enter', payload => {
    const roomId = socket.data.roomId;
    if (!roomId || !payload || typeof payload.carId !== 'string') return;
    const room = rooms.get(roomId);
    const p = room && room.players.get(socket.id);
    if (!room || !p) return;

    const car = room.cars.get(payload.carId);
    if (!car) return;
    if (car.driverId && car.driverId !== socket.id) {
      socket.emit('net:error', { message: 'Это водительское место уже занято другим игроком' });
      return;
    }
    car.driverId = socket.id;
    p.carId = car.id;
    io.to(roomId).emit('car:state', car);
    io.to(roomId).emit('room:players', getPlayersSummary(room));
  });

  socket.on('car:exit', () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    const p = room && room.players.get(socket.id);
    if (!room || !p || !p.carId) return;

    const car = room.cars.get(p.carId);
    if (car && car.driverId === socket.id) {
      car.driverId = null;
      io.to(roomId).emit('car:state', car);
    }
    p.carId = null;
    io.to(roomId).emit('room:players', getPlayersSummary(room));
  });

  socket.on('chat:send', payload => {
    const roomId = socket.data.roomId;
    if (!roomId || !payload || typeof payload.text !== 'string') return;
    const room = rooms.get(roomId);
    if (!room) return;

    const now = Date.now();
    if (now - (socket.data.lastMsgAt || 0) < 600) return; // анти-спам
    socket.data.lastMsgAt = now;

    const text = cleanText(payload.text, 140);
    if (!text) return;

    io.to(roomId).emit('chat:msg', {
      nick: socket.data.nick,
      text,
      ts: now
    });
  });

  socket.on('event:complete', () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    const p = room && room.players.get(socket.id);
    if (!room || !p) return;

    const now = Date.now();
    const prevClaim = room.lastRewardAt.get(socket.id) || 0;
    if (now - prevClaim < 15000) return; // защита от повторного начисления
    const distToEvent = Math.hypot(p.x - room.worldEvent.x, p.z - room.worldEvent.z);
    if (distToEvent > 45) return; // проверка координат на сервере

    room.lastRewardAt.set(socket.id, now);
    const reward = room.worldEvent.reward;
    socket.emit('reward:grant', { amount: reward, reason: room.worldEvent.title });

    // Генерируем следующее общее событие для всей комнаты
    const spots = [
      { title: 'Общий заезд в порт', x: 350, z: 350, reward: 280 },
      { title: 'Встреча у аэропорта', x: -450, z: 350, reward: 320 },
      { title: 'Горный чекпоинт', x: 450, z: -450, reward: 300 },
      { title: 'Гонка у стадиона', x: -350, z: -350, reward: 260 }
    ];
    room.worldEvent = spots[Math.floor(Math.random() * spots.length)];
    io.to(roomId).emit('event:update', room.worldEvent);
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Vice City Online Server listening on http://0.0.0.0:${PORT}`);
});
