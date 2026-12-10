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

app.use(express.static(ROOT_DIR, { index: false }));
if (fs.existsSync(PUBLIC_DIR_PATH) && fs.statSync(PUBLIC_DIR_PATH).isDirectory()) {
  app.use(express.static(PUBLIC_DIR_PATH, { index: false }));
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'vice-city-3d-project-ultimate-extreme-2026',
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
      passengerId: null,
      radioStationId: 'ua_hits',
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
    teams: new Map(),
    worldEvent: {
      title: 'Ночной заезд по проспекту Независимости',
      x: 250,
      z: 150,
      reward: 320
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
      gender: p.gender || 'male',
      outfit: p.outfit,
      hairStyle: p.hairStyle || 0,
      carId: p.carId,
      role: p.role || null,
      teamId: p.teamId || null
    });
  }
  return arr;
}

function broadcastTeamsState(room) {
  const list = [];
  for (const t of room.teams.values()) {
    list.push({
      id: t.id,
      name: t.name,
      leaderId: t.leaderId,
      members: Array.from(t.members)
    });
  }
  io.to(room.id).emit('team:state', { teams: list });
}

function leaveTeamInRoom(room, playerId) {
  const p = room.players.get(playerId);
  if (!p || !p.teamId) return;
  const team = room.teams.get(p.teamId);
  p.teamId = null;
  if (team) {
    team.members.delete(playerId);
    if (team.leaderId === playerId) {
      const nextLeader = team.members.values().next().value || null;
      team.leaderId = nextLeader;
    }
    if (team.members.size === 0) {
      room.teams.delete(team.id);
    }
  }
  broadcastTeamsState(room);
  io.to(room.id).emit('room:players', listPlayersSummary(room));
}

function clearPlayerFromCars(room, playerId) {
  for (const car of room.cars) {
    if (car.driverId === playerId) {
      car.driverId = null;
      if (car.passengerId) {
        const passPlayer = room.players.get(car.passengerId);
        if (passPlayer) {
          passPlayer.carId = null;
          passPlayer.role = null;
        }
        car.passengerId = null;
      }
      io.to(room.id).emit('car:state', {
        id: car.id,
        driverId: null,
        passengerId: null,
        radioStationId: car.radioStationId,
        x: car.x,
        y: car.y,
        z: car.z,
        yaw: car.yaw
      });
    } else if (car.passengerId === playerId) {
      car.passengerId = null;
      io.to(room.id).emit('car:state', {
        id: car.id,
        driverId: car.driverId,
        passengerId: null,
        radioStationId: car.radioStationId,
        x: car.x,
        y: car.y,
        z: car.z,
        yaw: car.yaw
      });
    }
  }
}

function removePlayerFromRoom(socket, roomId) {
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) return;

  leaveTeamInRoom(room, socket.id);
  clearPlayerFromCars(room, socket.id);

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
  socket.data.gender = 'male';
  socket.data.outfit = 0;
  socket.data.hairStyle = 0;
  socket.data.roomId = null;
  socket.data.lastSeen = Date.now();

  socket.on('auth:hello', (payload = {}) => {
    socket.data.lastSeen = Date.now();
    socket.data.nick = sanitizeNick(payload.nick) || socket.data.nick;
    socket.data.gender = payload.gender === 'female' ? 'female' : 'male';
    socket.data.outfit = Math.max(0, Math.min(12, Number(payload.outfit) || 0));
    socket.data.hairStyle = Math.max(0, Math.min(6, Number(payload.hairStyle) || 0));

    const curRoomId = socket.data.roomId;
    if (curRoomId && rooms.has(curRoomId)) {
      const room = rooms.get(curRoomId);
      const p = room.players.get(socket.id);
      if (p) {
        p.nick = socket.data.nick;
        p.gender = socket.data.gender;
        p.outfit = socket.data.outfit;
        p.hairStyle = socket.data.hairStyle;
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
    const gender = payload.gender === 'female' ? 'female' : socket.data.gender;
    const outfit = Math.max(0, Math.min(12, Number(payload.outfit) || 0));
    const hairStyle = Math.max(0, Math.min(6, Number(payload.hairStyle) || 0));
    socket.data.nick = nick;
    socket.data.gender = gender;
    socket.data.outfit = outfit;
    socket.data.hairStyle = hairStyle;

    const customCode = String(payload.roomId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
    const roomId = customCode || ('ROOM-' + Math.floor(1000 + Math.random() * 9000));
    const room = createRoom(roomId, payload.maxPlayers || MAX_PLAYERS_DEFAULT);

    socket.join(roomId);
    socket.data.roomId = roomId;

    room.players.set(socket.id, {
      id: socket.id,
      nick,
      gender,
      outfit,
      hairStyle,
      x: 0,
      y: 0,
      z: 12,
      yaw: 0,
      speed: 0,
      carId: null,
      role: null,
      teamId: null,
      lastSeen: Date.now()
    });

    socket.emit('room:joined', {
      roomId,
      maxPlayers: room.maxPlayers,
      players: listPlayersSummary(room),
      cars: room.cars,
      worldEvent: room.worldEvent
    });
    broadcastTeamsState(room);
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
    const gender = payload.gender === 'female' ? 'female' : socket.data.gender;
    const outfit = Math.max(0, Math.min(12, Number(payload.outfit) || 0));
    const hairStyle = Math.max(0, Math.min(6, Number(payload.hairStyle) || 0));
    socket.data.nick = nick;
    socket.data.gender = gender;
    socket.data.outfit = outfit;
    socket.data.hairStyle = hairStyle;

    socket.join(room.id);
    socket.data.roomId = room.id;

    room.players.set(socket.id, {
      id: socket.id,
      nick,
      gender,
      outfit,
      hairStyle,
      x: 0,
      y: 0,
      z: 12,
      yaw: 0,
      speed: 0,
      carId: null,
      role: null,
      teamId: null,
      lastSeen: Date.now()
    });

    socket.emit('room:joined', {
      roomId: room.id,
      maxPlayers: room.maxPlayers,
      players: listPlayersSummary(room),
      cars: room.cars,
      worldEvent: room.worldEvent
    });
    broadcastTeamsState(room);
    io.to(room.id).emit('room:players', listPlayersSummary(room));
    io.emit('rooms:list', listRoomsSummary());
  });

  socket.on('room:leave', () => {
    if (socket.data.roomId) {
      removePlayerFromRoom(socket, socket.data.roomId);
    }
  });

  socket.on('team:create', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const p = room.players.get(socket.id);
    if (!p) return;
    leaveTeamInRoom(room, socket.id);
    const teamId = 'TEAM-' + socket.id.slice(0, 5);
    const teamName = sanitizeNick(payload.name) || ('Команда ' + p.nick);
    room.teams.set(teamId, {
      id: teamId,
      name: teamName,
      leaderId: socket.id,
      members: new Set([socket.id])
    });
    p.teamId = teamId;
    broadcastTeamsState(room);
    io.to(roomId).emit('room:players', listPlayersSummary(room));
  });

  socket.on('team:invite', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const sender = room.players.get(socket.id);
    const targetId = String(payload.targetId || '');
    if (!sender || !targetId || !room.players.has(targetId) || targetId === socket.id) return;
    let team = sender.teamId ? room.teams.get(sender.teamId) : null;
    if (!team) {
      const teamId = 'TEAM-' + socket.id.slice(0, 5);
      team = {
        id: teamId,
        name: 'Команда ' + sender.nick,
        leaderId: socket.id,
        members: new Set([socket.id])
      };
      room.teams.set(teamId, team);
      sender.teamId = teamId;
      broadcastTeamsState(room);
    }
    io.to(targetId).emit('team:invite', {
      teamId: team.id,
      teamName: team.name,
      fromId: socket.id,
      fromNick: sender.nick
    });
  });

  socket.on('team:invite:respond', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const player = room.players.get(socket.id);
    if (!player) return;
    const accepted = Boolean(payload.accepted);
    const fromId = String(payload.fromId || '');
    const teamId = String(payload.teamId || '');

    if (!accepted) {
      if (fromId) {
        io.to(fromId).emit('team:invite:declined', { byId: socket.id, byNick: player.nick });
      }
      return;
    }

    const team = room.teams.get(teamId) || (fromId && room.players.get(fromId)?.teamId ? room.teams.get(room.players.get(fromId).teamId) : null);
    if (!team) return;

    leaveTeamInRoom(room, socket.id);
    team.members.add(socket.id);
    player.teamId = team.id;
    broadcastTeamsState(room);
    io.to(roomId).emit('room:players', listPlayersSummary(room));
  });

  socket.on('team:leave', () => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    leaveTeamInRoom(rooms.get(roomId), socket.id);
  });

  socket.on('passenger:invite', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const driver = room.players.get(socket.id);
    const targetId = String(payload.targetId || '');
    const carId = String(payload.carId || (driver && driver.carId) || '');
    if (!driver || !targetId || !room.players.has(targetId) || targetId === socket.id) return;

    const car = room.cars.find(c => c.id === carId) || room.cars.find(c => c.driverId === socket.id);
    if (!car) {
      socket.emit('net:error', { message: 'Сначала сядьте за руль автомобиля' });
      return;
    }
    if (car.passengerId && car.passengerId !== targetId) {
      socket.emit('net:error', { message: 'Пассажирское место уже занято' });
      return;
    }

    io.to(targetId).emit('passenger:invite', {
      carId: car.id,
      driverId: socket.id,
      driverNick: driver.nick
    });
  });

  socket.on('passenger:invite:respond', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const passenger = room.players.get(socket.id);
    if (!passenger) return;
    const accepted = Boolean(payload.accepted);
    const driverId = String(payload.driverId || '');
    const carId = String(payload.carId || '');

    if (!accepted) {
      if (driverId) {
        io.to(driverId).emit('passenger:invite:declined', { byId: socket.id, byNick: passenger.nick });
      }
      return;
    }

    const car = room.cars.find(c => c.id === carId) || room.cars.find(c => c.driverId === driverId);
    if (!car) return;
    if (car.passengerId && car.passengerId !== socket.id) {
      socket.emit('net:error', { message: 'Пассажирское место уже занято другим игроком' });
      return;
    }

    car.passengerId = socket.id;
    car.driverId = car.driverId || driverId || null;
    passenger.carId = car.id;
    passenger.role = 'passenger';

    io.to(roomId).emit('car:state', {
      id: car.id,
      driverId: car.driverId,
      passengerId: car.passengerId,
      radioStationId: car.radioStationId,
      x: car.x,
      y: car.y,
      z: car.z,
      yaw: car.yaw
    });
    io.to(roomId).emit('passenger:seated', {
      carId: car.id,
      driverId: car.driverId,
      passengerId: socket.id,
      passengerNick: passenger.nick,
      radioStationId: car.radioStationId
    });
    io.to(roomId).emit('room:players', listPlayersSummary(room));
  });

  socket.on('passenger:eject', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const requestedCarId = payload.carId ? String(payload.carId) : null;
    const car = room.cars.find(c =>
      (requestedCarId && c.id === requestedCarId && (c.driverId === socket.id || c.passengerId === socket.id)) ||
      c.driverId === socket.id ||
      c.passengerId === socket.id
    );
    if (!car || !car.passengerId) return;

    const exitedId = car.passengerId;
    const passPlayer = room.players.get(exitedId);
    if (passPlayer) {
      passPlayer.carId = null;
      passPlayer.role = null;
    }
    car.passengerId = null;

    io.to(roomId).emit('car:state', {
      id: car.id,
      driverId: car.driverId,
      passengerId: null,
      radioStationId: car.radioStationId,
      x: car.x,
      y: car.y,
      z: car.z,
      yaw: car.yaw
    });
    io.to(roomId).emit('passenger:exited', {
      carId: car.id,
      passengerId: exitedId,
      byId: socket.id
    });
    io.to(roomId).emit('room:players', listPlayersSummary(room));
  });

  socket.on('car:radio', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    const carId = String(payload.carId || '').slice(0, 32);
    const stationId = String(payload.stationId || 'ua_hits').slice(0, 24);
    const car = room.cars.find(c => c.id === carId && c.driverId === socket.id);
    if (!car) return;
    car.radioStationId = stationId;
    if (car.passengerId) {
      io.to(car.passengerId).emit('car:radio:sync', {
        carId: car.id,
        stationId: car.radioStationId,
        playing: payload.playing !== false
      });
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
    const gender = st.gender === 'female' ? 'female' : (st.gender === 'male' ? 'male' : p.gender);
    const outfit = typeof st.outfit === 'number' ? Math.max(0, Math.min(12, Math.floor(st.outfit))) : p.outfit;
    const hairStyle = typeof st.hairStyle === 'number' ? Math.max(0, Math.min(6, Math.floor(st.hairStyle))) : p.hairStyle;
    const carId = typeof st.carId === 'string' && st.carId ? st.carId.slice(0, 32) : null;
    const role = st.role === 'passenger' ? 'passenger' : (carId ? 'driver' : null);

    p.x = x; p.y = y; p.z = z; p.yaw = yaw; p.speed = speed; p.gender = gender; p.outfit = outfit; p.hairStyle = hairStyle; p.carId = carId; p.role = role;
    p.lastSeen = now;

    if (carId && role === 'driver') {
      const car = room.cars.find(c => c.id === carId);
      if (car && (!car.driverId || car.driverId === socket.id)) {
        car.driverId = socket.id;
        car.x = x; car.y = y; car.z = z; car.yaw = yaw;
        socket.to(roomId).emit('car:state', {
          id: car.id,
          driverId: socket.id,
          passengerId: car.passengerId,
          radioStationId: car.radioStationId,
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
      gender: p.gender,
      outfit: p.outfit,
      hairStyle: p.hairStyle,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: p.yaw,
      speed: p.speed,
      carId: p.carId,
      role: p.role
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
      p.role = 'driver';
      io.to(roomId).emit('car:state', {
        id: car.id,
        driverId: socket.id,
        passengerId: car.passengerId,
        radioStationId: car.radioStationId,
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

    clearPlayerFromCars(room, socket.id);
    p.carId = null;
    p.role = null;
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
      { title: 'Ночной заезд по проспекту Независимости', x: 250, z: 150, reward: 320 },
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
        leaveTeamInRoom(room, pid);
        clearPlayerFromCars(room, pid);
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
  console.log(`Vice City 3D Project Ultimate Extreme 2026 server listening on port ${PORT}`);
});
