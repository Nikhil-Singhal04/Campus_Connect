require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const path = require("path");
const dotenv = require("dotenv");

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });
dotenv.config();

const { Resend } = require("resend");
const sgMail = require("@sendgrid/mail");
const { pool, run, get, all, close } = require("./db");
const { initializeDatabase } = require("./init-db");
const chatRouter = require("./routes/chat");
const communityRouter = require("./routes/community");
const eventThreadsRouter = require("./routes/eventThreads");
const clubsRouter = require("./routes/clubs");
const { sendRegistrationNotifications } = require("./services/notificationService");

const {
  PORT = 4000,
  FRONTEND_ORIGIN = "http://127.0.0.1:5500,http://localhost:5500",
  JWT_SECRET,
  JWT_SIGNUP_PROOF_EXPIRY = "15m",
  OTP_EXPIRY_MINUTES = "10",
  OTP_PEPPER,
  REQUIRE_EMAIL_OTP = "false",
  DEV_ADMIN_KEY = "",
  ADMIN_EMAIL = "",
  ADMIN_PASSWORD = "",
  RESEND_API_KEY,
  RESEND_FROM_EMAIL,
  RESEND_AUDIENCE_NAME = "Campus Connect",
  SENDGRID_API_KEY,
  CONTACT_TO_EMAIL,
  CONTACT_FROM_EMAIL,
  CONTACT_SUBJECT_PREFIX = "Campus Connect"
} = process.env;

const emailOtpEnabled = String(REQUIRE_EMAIL_OTP).toLowerCase() === "true";

if (!JWT_SECRET || !OTP_PEPPER) {
  console.error("Missing required env vars. Check backend/.env.example");
  process.exit(1);
}

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error("ADMIN_EMAIL and ADMIN_PASSWORD are required in .env");
  process.exit(1);
}

if (emailOtpEnabled && (!RESEND_API_KEY || !RESEND_FROM_EMAIL)) {
  console.warn("WARNING: REQUIRE_EMAIL_OTP=true but RESEND_API_KEY/RESEND_FROM_EMAIL not set. OTP codes will be logged to console instead of emailed.");
}

const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
const sendgridReady = Boolean(SENDGRID_API_KEY && CONTACT_TO_EMAIL && CONTACT_FROM_EMAIL);
if (SENDGRID_API_KEY) {
  sgMail.setApiKey(SENDGRID_API_KEY);
}
const contactSubjectPrefix = String(CONTACT_SUBJECT_PREFIX || "Campus Connect").trim();
const app = express();
const frontendDir = path.resolve(__dirname, "..", "Frontend");
const allowedOrigins = String(FRONTEND_ORIGIN)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

function isLoopbackOrigin(origin) {
  try {
    const parsed = new URL(origin);
    const hostname = (parsed.hostname || "").toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch (_error) {
    return false;
  }
}

function isPrivateNetworkOrigin(origin) {
  try {
    const parsed = new URL(origin);
    const hostname = (parsed.hostname || "").toLowerCase();

    if (/^10\./.test(hostname)) return true;
    if (/^192\.168\./.test(hostname)) return true;

    const match172 = hostname.match(/^172\.(\d{1,3})\./);
    if (match172) {
      const secondOctet = Number(match172[1]);
      if (secondOctet >= 16 && secondOctet <= 31) return true;
    }

    return false;
  } catch (_error) {
    return false;
  }
}

app.use(express.json({ limit: "5mb" }));
app.use(
  cors({
    origin(origin, callback) {
      if (
        !origin ||
        origin === "null" ||
        allowedOrigins.includes(origin) ||
        isLoopbackOrigin(origin) ||
        isPrivateNetworkOrigin(origin)
      ) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "POST", "PATCH"],
    credentials: false
  })
);

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 250,
  standardHeaders: true,
  legacyHeaders: false
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many OTP requests. Try again shortly." }
});

const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please slow down." }
});

const adminLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many admin requests. Please slow down." }
});

const contactLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many contact requests. Please try again later." }
});

app.use(globalLimiter);
app.use("/api/chat", chatRouter);
app.use('/api/connectx', communityRouter);
app.use('/api/event-threads', eventThreadsRouter);
app.use('/api/clubs', clubsRouter);

const frontendHtmlRoutes = [
  'admin',
  'clubs',
  'connectx',
  'dashboard',
  'event-discussion',
  'event-register',
  'index',
  'organiser',
  'payment',
  'profile',
  'settings',
  'signin',
  'signup'
];

for (const routeName of frontendHtmlRoutes) {
  app.get(`/${routeName}`, (_req, res) => {
    res.sendFile(path.join(frontendDir, `${routeName}.html`));
  });
}

app.get('/', (_req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

function hashOtp(code) {
  return crypto.createHash("sha256").update(`${code}:${OTP_PEPPER}`).digest("hex");
}

function createOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function isValidEmail(email) {
  return /^\S+@\S+\.\S+$/.test(email || "");
}

function isValidUsername(username) {
  return /^[a-z0-9_]{4,16}$/.test(username || "");
}

function jsonError(res, status, message) {
  res.status(status).json({ message });
}

function isValidDataImage(value) {
  if (!value) return true;
  if (typeof value !== "string") return false;
  if (!value.startsWith("data:image/")) return false;
  if (!value.includes(";base64,")) return false;

  // Keep inline poster payloads bounded so event POST requests remain lightweight.
  return Buffer.byteLength(value, "utf8") <= 2 * 1024 * 1024;
}

function normalizeApprovalStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (status === "approved") return "Approved";
  if (status === "rejected") return "Rejected";
  return "Pending";
}

function normalizeEventRow(row) {
  if (!row) return row;

  return {
    ...row,
    eventType: row.eventType ?? row.eventtype ?? row.event_type,
    maxTeamSize: row.maxTeamSize ?? row.maxtteamsize ?? row.max_team_size,
    posterImage: row.posterImage ?? row.posterimage ?? row.poster_image,
    image: row.image ?? row.posterimage ?? row.poster_image,
    approvalStatus: row.approvalStatus ?? row.approvalstatus ?? row.approval_status,
    editChangeSummary: row.editChangeSummary ?? row.editchangesummary ?? row.edit_change_summary,
    editRequestedAt: row.editRequestedAt ?? row.editrequestedat ?? row.edit_requested_at,
    deleteRequestReason: row.deleteRequestReason ?? row.deleterequestreason ?? row.delete_request_reason,
    deleteRequestedAt: row.deleteRequestedAt ?? row.deleterequestedat ?? row.delete_requested_at,
    organizerId: row.organizerId ?? row.organizerid ?? row.organizer_id,
    createdBy: row.createdBy ?? row.createdby ?? row.created_by,
    createdAt: row.createdAt ?? row.createdat ?? row.created_at,
    registrationCount: row.registrationCount ?? row.registrationcount
  };
}

function normalizeUserRow(row) {
  if (!row) return row;

  return {
    ...row,
    accountType: row.accountType ?? row.accounttype ?? row.account_type,
    firstName: row.firstName ?? row.firstname ?? row.first_name,
    lastName: row.lastName ?? row.lastname ?? row.last_name,
    regNo: row.regNo ?? row.regno ?? row.reg_no,
    programOrUnit: row.programOrUnit ?? row.programorunit ?? row.program_or_unit,
    yearOrDesignation: row.yearOrDesignation ?? row.yearordesignation ?? row.year_or_designation,
    createdAt: row.createdAt ?? row.createdat ?? row.created_at
  };
}

function normalizeMaxTeamSize(value, fallback = 6) {
  const parsed = Number(value);
  const base = Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
  return Math.min(6, Math.max(1, base));
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function getAdminKeyFromRequest(req) {
  const headerKey = String(req.headers["x-admin-key"] || "").trim();
  if (headerKey) {
    return headerKey;
  }

  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }

  return "";
}

function requireDeveloper(req, res, next) {
  // Check for valid admin JWT token first
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload && payload.role === "admin") {
        return next();
      }
    } catch (_error) {
      // Fall through to check x-admin-key
    }
  }

  // Fall back to checking dev admin key
  if (!String(DEV_ADMIN_KEY || "").trim()) {
    return jsonError(res, 503, "Admin access is not configured on this server.");
  }

  const provided = getAdminKeyFromRequest(req);
  if (!provided || !constantTimeEqual(provided, DEV_ADMIN_KEY)) {
    return jsonError(res, 403, "Developer access denied.");
  }

  return next();
}

function getSessionPayload(req) {
  const authHeader = String(req.headers.authorization || "");
  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return null;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload || payload.scope !== "session") {
      return null;
    }
    return payload;
  } catch (_error) {
    return null;
  }
}

// Database initialization is now in init-db.js
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "campus-connect-auth-api" });
});

app.get("/api/config", (_req, res) => {
  res.json({
    requireEmailOtp: emailOtpEnabled
  });
});

app.post("/api/contact", contactLimiter, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const subject = String(req.body.subject || "").trim();
    const message = String(req.body.message || "").trim();

    if (!name || !email || !subject || !message) {
      return jsonError(res, 400, "Name, email, subject, and message are required.");
    }

    if (!isValidEmail(email)) {
      return jsonError(res, 400, "Please provide a valid email address.");
    }

    if (message.length > 2000) {
      return jsonError(res, 400, "Message is too long. Please shorten it.");
    }

    if (!sendgridReady) {
      return jsonError(res, 503, "Contact email is not configured.");
    }

    const subjectLine = `${contactSubjectPrefix || "Campus Connect"}: ${subject}`;
    const textBody = [
      "New contact message:",
      "",
      `Name: ${name}`,
      `Email: ${email}`,
      `Subject: ${subject}`,
      "",
      message
    ].join("\n");

    await sgMail.send({
      to: CONTACT_TO_EMAIL,
      from: CONTACT_FROM_EMAIL,
      replyTo: email,
      subject: subjectLine,
      text: textBody
    });

    await run(
      `INSERT INTO contact_messages (name, email, subject, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      [name, email, subject, message, Date.now()]
    );

    return res.json({ message: "Message sent successfully." });
  } catch (error) {
    console.error("Contact form error:", error);
    const sendgridMessage = error?.response?.body?.errors?.[0]?.message;
    return jsonError(res, 500, sendgridMessage || error.message || "Could not send message right now.");
  }
});

app.get("/api/admin/contact-messages", adminLimiter, requireDeveloper, async (_req, res) => {
  try {
    const messages = await all(
      `SELECT id, name, email, subject, message, created_at AS "createdAt", replied_at AS "repliedAt", reply_subject AS "replySubject", reply_message AS "replyMessage"
       FROM contact_messages
       ORDER BY created_at DESC
       LIMIT 100`
    );

    return res.json({ count: messages.length, messages });
  } catch (error) {
    console.error("Admin contact messages error:", error);
    return jsonError(res, 500, "Could not fetch contact messages right now.");
  }
});

app.post("/api/admin/contact-messages/:id/reply", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const messageId = Number(req.params.id);
    const subject = String(req.body.subject || "").trim();
    const message = String(req.body.message || "").trim();

    if (!Number.isFinite(messageId) || messageId <= 0) {
      return jsonError(res, 400, "Invalid message id.");
    }

    if (!subject || !message) {
      return jsonError(res, 400, "Subject and message are required.");
    }

    if (!sendgridReady) {
      return jsonError(res, 503, "Contact email is not configured.");
    }

    const original = await get(
      `SELECT id, name, email, subject, message FROM contact_messages WHERE id = ?`,
      [messageId]
    );

    if (!original) {
      return jsonError(res, 404, "Contact message not found.");
    }

    const subjectLine = subject.toLowerCase().startsWith("re:") ? subject : `Re: ${subject}`;

    await sgMail.send({
      to: original.email,
      from: CONTACT_FROM_EMAIL,
      replyTo: CONTACT_FROM_EMAIL,
      subject: subjectLine,
      text: [
        `Hello ${original.name},`,
        "",
        message,
        "",
        "--- Original message ---",
        `Subject: ${original.subject}`,
        `Message: ${original.message}`
      ].join("\n")
    });

    await run(
      `UPDATE contact_messages SET replied_at = ?, reply_subject = ?, reply_message = ? WHERE id = ?`,
      [Date.now(), subjectLine, message, messageId]
    );

    return res.json({ message: "Reply sent successfully." });
  } catch (error) {
    console.error("Admin contact reply error:", error);
    const sendgridMessage = error?.response?.body?.errors?.[0]?.message;
    return jsonError(res, 500, sendgridMessage || error.message || "Could not send reply right now.");
  }
});

app.get("/api/debug/events", async (_req, res) => {
  try {
    const events = await all(`SELECT * FROM events`);
    return res.json({ count: events.length, events });
  } catch (error) {
    console.error("Debug events error:", error);
    return jsonError(res, 500, "Could not fetch debug events.");
  }
});

app.post("/api/events", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, account_type, username FROM users WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    if (user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can create events.");
    }

    const {
      title,
      eventType,
      department,
      date,
      time,
      location,
      description,
      eventPrice = "Free",
      maxTeamSize = 6,
      posterImage = ""
    } = req.body;

    if (!title || !eventType || !department || !date || !time || !location || !description) {
      return jsonError(res, 400, "Missing required event fields.");
    }

    const normalizedEventPrice = String(eventPrice || "Free").trim() || "Free";
    const normalizedMaxTeamSize = normalizeMaxTeamSize(maxTeamSize, 6);

    if (!isValidDataImage(posterImage)) {
      return jsonError(res, 400, "Poster image must be a valid image upload under 2MB.");
    }

    await run(
      `INSERT INTO events (title, event_type, department, date, time, location, description, event_price, max_team_size, poster_image, approval_status, organizer_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        title,
        eventType,
        department,
        date,
        time,
        location,
        description,
        normalizedEventPrice,
        normalizedMaxTeamSize,
        posterImage || null,
        "Pending",
        user.id,
        user.username,
        Date.now()
      ]
    );

    return res.status(201).json({ message: "Event created successfully." });
  } catch (error) {
    console.error("Create event error:", error);
    return jsonError(res, 500, "Could not create event right now.");
  }
});

app.patch("/api/organizer/events/:id", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, account_type FROM users WHERE id = ?`,
      [session.userId]
    );

    if (!user || user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can edit events.");
    }

    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const {
      title,
      eventType,
      department,
      date,
      time,
      location,
      description,
      eventPrice = "Free",
      maxTeamSize = 6,
      posterImage = ""
    } = req.body;

    if (!title || !eventType || !department || !date || !time || !location || !description) {
      return jsonError(res, 400, "Missing required event fields.");
    }

    if (!isValidDataImage(posterImage)) {
      return jsonError(res, 400, "Poster image must be a valid image upload under 2MB.");
    }

    const ownedEvent = await get(
      `SELECT id, title, event_type AS eventType, department, date, time, location, description, event_price AS price, max_team_size AS maxTeamSize, poster_image AS posterImage
       FROM events WHERE id = ? AND organizer_id = ?`,
      [eventId, user.id]
    );

    if (!ownedEvent) {
      return jsonError(res, 404, "Event not found.");
    }

    const normalizedEventPrice = String(eventPrice || "Free").trim() || "Free";
    const normalizedMaxTeamSize = normalizeMaxTeamSize(maxTeamSize, Number(ownedEvent.maxTeamSize) || 6);
    const normalizedPoster = posterImage || null;

    const changes = [];
    const comparisons = [
      ["Title", String(ownedEvent.title || ""), String(title || "")],
      ["Event Type", String(ownedEvent.eventType || ""), String(eventType || "")],
      ["Department", String(ownedEvent.department || ""), String(department || "")],
      ["Date", String(ownedEvent.date || ""), String(date || "")],
      ["Time", String(ownedEvent.time || ""), String(time || "")],
      ["Location", String(ownedEvent.location || ""), String(location || "")],
      ["Description", String(ownedEvent.description || ""), String(description || "")],
      ["Price", String(ownedEvent.price || "Free"), String(normalizedEventPrice || "Free")],
      ["Max Team Size", String(ownedEvent.maxTeamSize || 6), String(normalizedMaxTeamSize || 6)]
    ];

    for (const [field, previousValue, nextValue] of comparisons) {
      if (previousValue !== nextValue) {
        changes.push({ field, from: previousValue, to: nextValue });
      }
    }

    const previousPoster = String(ownedEvent.posterImage || "").trim();
    const nextPoster = String(normalizedPoster || "").trim();
    if (previousPoster !== nextPoster) {
      changes.push({
        field: "Poster Image",
        from: previousPoster ? "Uploaded" : "None",
        to: nextPoster ? "Uploaded" : "None"
      });
    }

    if (!changes.length) {
      return jsonError(res, 400, "No changes detected to submit for approval.");
    }

    const editChangeSummary = JSON.stringify({
      requestedAt: Date.now(),
      changes
    });

    await run(
      `UPDATE events
       SET title = ?, event_type = ?, department = ?, date = ?, time = ?, location = ?, description = ?, event_price = ?, max_team_size = ?, poster_image = ?, approval_status = 'Pending', edit_change_summary = ?, edit_requested_at = ?
       WHERE id = ? AND organizer_id = ?`,
      [
        title,
        eventType,
        department,
        date,
        time,
        location,
        description,
        normalizedEventPrice,
        normalizedMaxTeamSize,
        normalizedPoster,
        editChangeSummary,
        Date.now(),
        eventId,
        user.id
      ]
    );

    return res.json({ message: "Event updated successfully. Status moved to Pending for review." });
  } catch (error) {
    console.error("Update organizer event error:", error);
    return jsonError(res, 500, "Could not update event right now.");
  }
});

app.get("/api/events", async (req, res) => {
  try {
    const { department = "", eventType = "" } = req.query;
    let sql = `SELECT id, title, event_type AS eventType, department, date, time, location, description, event_price AS price, max_team_size AS maxTeamSize, poster_image AS posterImage, poster_image AS image, approval_status AS approvalStatus, created_by AS createdBy, created_at AS createdAt FROM events`;
    const params = [];
    const conditions = [`approval_status = 'Approved'`];

    if (department && department !== "All") {
      conditions.push(`department = ?`);
      params.push(department);
    }

    if (eventType && eventType !== "All") {
      conditions.push(`event_type = ?`);
      params.push(eventType);
    }

    sql += ` WHERE ${conditions.join(" AND ")}`;

    sql += ` ORDER BY created_at DESC`;

    const events = (await all(sql, params)).map(normalizeEventRow);
    console.log("Events fetched:", { count: events.length, filters: { department, eventType } });
    return res.json({ events });
  } catch (error) {
    console.error("List events error:", error);
    return jsonError(res, 500, "Could not fetch events right now.");
  }
});

app.post("/api/events/:id/register", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, account_type, first_name, last_name, email, year_or_designation
       FROM users
       WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    if (user.account_type !== "Student") {
      return jsonError(res, 403, "Only student accounts can register for events.");
    }

    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(
      `SELECT id, title, approval_status AS approvalStatus, max_team_size AS maxTeamSize, date
       FROM events
       WHERE id = ?`,
      [eventId]
    );

    const approvalStatus = String(event?.approvalStatus ?? event?.approvalstatus ?? event?.approval_status ?? "").trim();
    const normalizedApproval = approvalStatus.toLowerCase();

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    if (normalizedApproval !== "approved") {
      return jsonError(res, 403, "Event is not approved yet.");
    }

    // Check if event date has passed
    if (event.date) {
      try {
        const eventDate = new Date(event.date);
        const today = new Date();
        eventDate.setHours(0, 0, 0, 0);
        today.setHours(0, 0, 0, 0);
        if (eventDate < today) {
          return jsonError(res, 410, "Cannot register for past events.");
        }
      } catch (_dateError) {
        // Continue if date parsing fails
      }
    }

    const fullName = String(req.body.name || `${user.first_name || ""} ${user.last_name || ""}`).trim();
    const email = String(req.body.email || user.email || "").trim().toLowerCase();
    const phone = String(req.body.phone || "").trim();
    const yearOrDesignation = String(req.body.year || user.year_or_designation || "").trim();
    const teamSize = normalizeMaxTeamSize(req.body.teamSize, 1);
    const additionalMembers = Array.isArray(req.body.additionalMembers) ? req.body.additionalMembers : [];
    const notes = String(req.body.notes || "").trim();
    const pricingLabel = String(req.body.pricingLabel || "Free Entry").trim() || "Free Entry";
    const paymentPath = String(req.body.paymentPath || "").trim();
    const eventMaxTeamSize = normalizeMaxTeamSize(event.maxTeamSize ?? event.maxteamsize ?? event.max_team_size, 6);

    if (!fullName || !email || !phone) {
      return jsonError(res, 400, "Name, email, and phone are required.");
    }

    if (!isValidEmail(email)) {
      return jsonError(res, 400, "Please provide a valid email address.");
    }

    if (!/^\+?[0-9\-\s]{7,15}$/.test(phone)) {
      return jsonError(res, 400, "Please provide a valid phone number.");
    }

    if (teamSize > eventMaxTeamSize) {
      return jsonError(res, 400, `Maximum team size for this event is ${eventMaxTeamSize}.`);
    }

    if (teamSize > 1) {
      const expectedMembers = teamSize - 1;
      const cleanedMembers = additionalMembers
        .slice(0, expectedMembers)
        .map((member) => ({
          name: String(member?.name || "").trim(),
          regNo: String(member?.regNo || "").trim()
        }));

      if (cleanedMembers.length < expectedMembers) {
        return jsonError(res, 400, "Please provide all additional team member details.");
      }

      const hasMissingMemberField = cleanedMembers.some((member) => !member.name || !member.regNo);
      if (hasMissingMemberField) {
        return jsonError(res, 400, "Please provide name and reg no. for all additional team members.");
      }
    }

    // Payment collection is temporarily disabled, so registrations proceed without a payment reference.

    const existing = await get(
      `SELECT id FROM event_registrations WHERE event_id = ? AND user_id = ?`,
      [eventId, user.id]
    );

    if (existing) {
      return jsonError(res, 409, "You are already registered for this event.");
    }

    const insertResult = await run(
      `INSERT INTO event_registrations (
        event_id, user_id, full_name, email, phone, year_or_designation, notes, pricing_label, payment_path, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [eventId, user.id, fullName, email, phone, yearOrDesignation, notes, pricingLabel, paymentPath || null, Date.now()]
    );

    // Auto-join the event chat group
    try {
      const clubId = `event_${eventId}`;
      // Double check if the club entry exists in case it was created/approved before this system was in place
      const existingClub = await get(`SELECT id FROM clubs WHERE id = ?`, [clubId]);
      if (!existingClub) {
        await run(
          `INSERT INTO clubs (id, name, description, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          [clubId, event.title, `Event Chat Group for ${event.title}`, Date.now()]
        );
      }
      // Add the user to the club memberships
      await run(
        `INSERT INTO club_memberships (club_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (club_id, user_id) DO NOTHING`,
        [clubId, user.id, Date.now()]
      );
      // Also ensure the organizer is a member in case they weren't added
      const organizer = await get(`SELECT organizer_id FROM events WHERE id = ?`, [eventId]);
      if (organizer) {
        await run(
          `INSERT INTO club_memberships (club_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (club_id, user_id) DO NOTHING`,
          [clubId, organizer.organizer_id, Date.now()]
        );
      }
    } catch (clubErr) {
      console.error("Auto-join event chat group failed:", clubErr);
    }

    try {
      await sendRegistrationNotifications({
        resend,
        fullName,
        email,
        event: {
          title: event.title,
          date: event.date,
          time: event.time,
          location: event.location
        },
        pricingLabel
      });
    } catch (notifyError) {
      console.error("Registration notification error:", notifyError);
    }

    return res.status(201).json({
      message: "Registration successful.",
      registration: {
        id: insertResult.lastID,
        eventId,
        eventTitle: event.title,
        paymentPath: paymentPath || null
      }
    });
  } catch (error) {
    console.error("Event registration error:", error);
    return jsonError(res, 500, "Could not complete registration right now.");
  }
});

app.get("/api/me/registrations", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, account_type FROM users WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    if (user.account_type !== "Student") {
      return jsonError(res, 403, "Only student accounts can access registrations.");
    }

    const registrations = await all(
      `SELECT
          r.id,
          r.event_id AS eventId,
          r.full_name AS fullName,
          r.email,
          r.phone,
          r.year_or_designation AS yearOrDesignation,
          r.notes,
          r.pricing_label AS pricingLabel,
          r.payment_path AS paymentPath,
          r.created_at AS createdAt,
          e.title AS eventTitle,
          e.event_type AS eventType,
          e.department,
          e.date,
          e.time,
          e.location,
          e.poster_image AS posterImage,
          e.poster_image AS image
       FROM event_registrations r
       INNER JOIN events e ON e.id = r.event_id
       WHERE r.user_id = ?
       ORDER BY r.created_at DESC`,
      [user.id]
    );

    return res.json({ count: registrations.length, registrations });
  } catch (error) {
    console.error("My registrations error:", error);
    return jsonError(res, 500, "Could not fetch your registrations right now.");
  }
});

app.get("/api/organizer/events", async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(`SELECT id, account_type FROM users WHERE id = ?`, [session.userId]);
    if (!user || user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can access this data.");
    }

    const events = (await all(
      `SELECT
          e.id,
          e.title,
          e.event_type AS eventType,
          e.department,
          e.date,
          e.time,
          e.location,
          e.description,
          e.max_team_size AS maxTeamSize,
          e.poster_image AS posterImage,
          e.poster_image AS image,
          e.approval_status AS approvalStatus,
          e.delete_request_reason AS deleteRequestReason,
          e.delete_requested_at AS deleteRequestedAt,
          e.created_by AS createdBy,
          e.created_at AS createdAt,
           e.event_price AS price,
          COUNT(r.id) AS registrationCount
       FROM events e
       LEFT JOIN event_registrations r ON r.event_id = e.id
       WHERE e.organizer_id = ?
       GROUP BY e.id
       ORDER BY e.created_at DESC`,
      [user.id]
    )).map(normalizeEventRow);

    return res.json({ events });
  } catch (error) {
    console.error("Organizer events error:", error);
    return jsonError(res, 500, "Could not fetch organizer events right now.");
  }
});

app.post("/api/organizer/events/:id/delete-request", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(`SELECT id, account_type FROM users WHERE id = ?`, [session.userId]);
    if (!user || user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can request event deletion.");
    }

    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const reason = String(req.body.reason || "").trim();
    if (reason.length < 10) {
      return jsonError(res, 400, "Please provide a proper deletion reason (at least 10 characters).");
    }

    const event = await get(
      `SELECT id, approval_status AS approvalStatus, delete_requested_at AS deleteRequestedAt
       FROM events
       WHERE id = ? AND organizer_id = ?`,
      [eventId, user.id]
    );

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    if (event.deleteRequestedAt) {
      return jsonError(res, 409, "A deletion request is already pending for this event.");
    }

    if (String(event.approvalStatus || "").toLowerCase() !== "approved") {
      return jsonError(res, 400, "Only approved events can be submitted for deletion approval.");
    }

    await run(
      `UPDATE events
       SET delete_request_reason = ?, delete_requested_at = ?
       WHERE id = ? AND organizer_id = ?`,
      [reason, Date.now(), eventId, user.id]
    );

    return res.json({ message: "Deletion request submitted for admin approval." });
  } catch (error) {
    console.error("Organizer delete request error:", error);
    return jsonError(res, 500, "Could not submit deletion request right now.");
  }
});

app.get("/api/organizer/events/:id/registrations", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(`SELECT id, account_type FROM users WHERE id = ?`, [session.userId]);
    if (!user || user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can access this data.");
    }

    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(
      `SELECT id, title FROM events WHERE id = ? AND organizer_id = ?`,
      [eventId, user.id]
    );

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    const registrations = await all(
      `SELECT
          id,
          event_id AS eventId,
          user_id AS userId,
          full_name AS fullName,
          email,
          phone,
          year_or_designation AS yearOrDesignation,
          notes,
          pricing_label AS pricingLabel,
           payment_path AS paymentPath,
          created_at AS createdAt
       FROM event_registrations
       WHERE event_id = ?
       ORDER BY created_at DESC`,
      [eventId]
    );

    return res.json({ event: { id: event.id, title: event.title }, count: registrations.length, registrations });
  } catch (error) {
    console.error("Organizer registrations error:", error);
    return jsonError(res, 500, "Could not fetch event registrations right now.");
  }
});

app.get("/api/admin/events", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const { status = "Pending" } = req.query;
    const normalizedStatus = normalizeApprovalStatus(status);
    const params = [];
    let sql = `SELECT
      e.id,
      e.title,
      e.event_type AS eventType,
      e.department,
      e.date,
      e.time,
      e.location,
      e.description,
      e.event_price AS price,
      e.max_team_size AS maxTeamSize,
      e.poster_image AS posterImage,
      e.poster_image AS image,
      e.approval_status AS approvalStatus,
      e.edit_change_summary AS editChangeSummary,
      e.edit_requested_at AS editRequestedAt,
      e.delete_request_reason AS deleteRequestReason,
      e.delete_requested_at AS deleteRequestedAt,
      e.organizer_id AS organizerId,
      e.created_by AS createdBy,
      e.created_at AS createdAt,
      COUNT(r.id) AS registrationCount
      FROM events e
      LEFT JOIN event_registrations r ON r.event_id = e.id`;

    if (normalizedStatus !== "Pending" || String(status || "").trim().toLowerCase() === "pending") {
      sql += ` WHERE e.approval_status = ?`;
      params.push(normalizedStatus);
    }

    sql += ` GROUP BY e.id ORDER BY e.created_at DESC`;

    const events = (await all(sql, params)).map(normalizeEventRow);
    return res.json({ count: events.length, events });
  } catch (error) {
    console.error("Admin events error:", error);
    return jsonError(res, 500, "Could not fetch events right now.");
  }
});

app.get("/api/admin/events/deletion-requests", adminLimiter, requireDeveloper, async (_req, res) => {
  try {
    const events = (await all(
      `SELECT
          e.id,
          e.title,
          e.event_type AS eventType,
          e.department,
          e.date,
          e.time,
          e.location,
          e.description,
          e.event_price AS price,
          e.max_team_size AS maxTeamSize,
          e.approval_status AS approvalStatus,
          e.delete_request_reason AS deleteRequestReason,
          e.delete_requested_at AS deleteRequestedAt,
          e.created_by AS createdBy,
          e.created_at AS createdAt,
          COUNT(r.id) AS registrationCount
       FROM events e
       LEFT JOIN event_registrations r ON r.event_id = e.id
       WHERE e.delete_requested_at IS NOT NULL
       GROUP BY e.id
       ORDER BY e.delete_requested_at DESC`
     )).map(normalizeEventRow);

    return res.json({ count: events.length, events });
  } catch (error) {
    console.error("Admin deletion requests error:", error);
    return jsonError(res, 500, "Could not fetch deletion requests right now.");
  }
});

app.get("/api/admin/registrations", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(500, Math.floor(requestedLimit)))
      : 100;

    const registrations = await all(
      `SELECT
          r.id,
          r.event_id AS eventId,
          r.user_id AS userId,
          r.full_name AS fullName,
          r.email,
          r.phone,
          r.year_or_designation AS yearOrDesignation,
          r.notes,
          r.pricing_label AS pricingLabel,
          r.payment_path AS paymentPath,
          r.created_at AS createdAt,
          e.title AS eventTitle,
          e.department,
          e.date,
          e.time,
          e.created_by AS organizerUsername
       FROM event_registrations r
       INNER JOIN events e ON e.id = r.event_id
       ORDER BY r.created_at DESC
       LIMIT ?`,
      [limit]
    );

    return res.json({ count: registrations.length, registrations });
  } catch (error) {
    console.error("Admin registrations error:", error);
    return jsonError(res, 500, "Could not fetch registrations right now.");
  }
});

app.get("/api/admin/events/:id/registrations", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(`SELECT id, title FROM events WHERE id = ?`, [eventId]);
    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    const registrations = await all(
      `SELECT
          r.id,
          r.event_id AS eventId,
          r.user_id AS userId,
          r.full_name AS fullName,
          r.email,
          r.phone,
          r.year_or_designation AS yearOrDesignation,
          r.notes,
          r.pricing_label AS pricingLabel,
          r.payment_path AS paymentPath,
          r.created_at AS createdAt,
          e.title AS eventTitle,
          e.department,
          e.date,
          e.time,
          e.created_by AS organizerUsername
       FROM event_registrations r
       INNER JOIN events e ON e.id = r.event_id
       WHERE r.event_id = ?
       ORDER BY r.created_at DESC`,
      [eventId]
    );

    return res.json({ eventId, eventTitle: event.title, count: registrations.length, registrations });
  } catch (error) {
    console.error("Admin event registrations error:", error);
    return jsonError(res, 500, "Could not fetch event registrations right now.");
  }
});

app.patch("/api/admin/events/:id/approve", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(`SELECT id, title, organizer_id, approval_status AS approvalStatus FROM events WHERE id = ?`, [eventId]);
    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    if (event.approvalStatus === "Approved") {
      return res.json({ message: "Event is already approved." });
    }

    await run(`UPDATE events SET approval_status = 'Approved', edit_change_summary = NULL, edit_requested_at = NULL WHERE id = ?`, [eventId]);

    // Create/update the event club and join organizer
    try {
      const clubId = `event_${eventId}`;
      await run(
        `INSERT INTO clubs (id, name, description, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
        [clubId, event.title, `Event Chat Group for ${event.title}`, Date.now()]
      );
      await run(
        `INSERT INTO club_memberships (club_id, user_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT (club_id, user_id) DO NOTHING`,
        [clubId, event.organizer_id, Date.now()]
      );
    } catch (clubErr) {
      console.error("Failed to create club or enroll organizer on event approval:", clubErr);
    }

    return res.json({ message: "Event approved successfully." });
  } catch (error) {
    console.error("Approve event error:", error);
    return jsonError(res, 500, "Could not approve event right now.");
  }
});

app.patch("/api/admin/events/:id/approve-delete", adminLimiter, requireDeveloper, async (req, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(`SELECT id, delete_requested_at AS deleteRequestedAt FROM events WHERE id = ?`, [eventId]);
    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    if (!event.deleteRequestedAt) {
      return jsonError(res, 400, "No pending deletion request found for this event.");
    }

    await run(`DELETE FROM event_registrations WHERE event_id = ?`, [eventId]);
    await run(`DELETE FROM events WHERE id = ?`, [eventId]);
    await run(`DELETE FROM clubs WHERE id = ?`, [`event_${eventId}`]);
    return res.json({ message: "Event deleted after admin approval." });
  } catch (error) {
    console.error("Approve delete event error:", error);
    return jsonError(res, 500, "Could not approve deletion right now.");
  }
});

app.delete("/api/events/:id", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, account_type FROM users WHERE id = ?`,
      [session.userId]
    );

    if (!user || user.account_type !== "Organizer") {
      return jsonError(res, 403, "Only organizers can access this action.");
    }

    const eventId = Number(req.params.id);
    const event = await get(`SELECT organizer_id FROM events WHERE id = ?`, [eventId]);

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    if (event.organizer_id !== user.id) {
      return jsonError(res, 403, "You can only delete your own events.");
    }

    return jsonError(res, 403, "Direct deletion is disabled. Submit a deletion request for admin approval.");
  } catch (error) {
    console.error("Delete event error:", error);
    return jsonError(res, 500, "Could not delete event right now.");
  }
});

app.post("/api/admin/login", adminLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return jsonError(res, 400, "Email and password are required.");
    }

    if (email !== ADMIN_EMAIL || password !== ADMIN_PASSWORD) {
      return jsonError(res, 401, "Invalid email or password.");
    }

    const adminToken = jwt.sign(
      { role: "admin", email: ADMIN_EMAIL },
      JWT_SECRET,
      { expiresIn: "8h" }
    );

    res.json({ token: adminToken, email: ADMIN_EMAIL });
  } catch (error) {
    console.error("Admin login error:", error);
    return jsonError(res, 500, "Login failed. Please try again.");
  }
});

app.get("/api/admin/users", adminLimiter, requireDeveloper, async (_req, res) => {
  try {
    const users = (await all(
      `SELECT
        id,
        account_type AS accountType,
        first_name AS firstName,
        last_name AS lastName,
        reg_no AS regNo,
        department,
        program_or_unit AS programOrUnit,
        year_or_designation AS yearOrDesignation,
        email,
        username,
        created_at AS createdAt
       FROM users
       ORDER BY id DESC`
       )).map(normalizeUserRow);

    res.json({ count: users.length, users });
  } catch (error) {
    console.error("Admin list users error:", error);
    return jsonError(res, 500, "Could not fetch users right now.");
  }
});
app.post("/api/auth/otp/send", otpLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!isValidEmail(email)) {
      return jsonError(res, 400, "Please provide a valid email address.");
    }

    const now = Date.now();
    const blockCheck = await get(
      `SELECT created_at FROM otp_challenges
       WHERE email = ? AND attempts >= 3 AND created_at > ?
       ORDER BY id DESC LIMIT 1`,
      [email, now - 30 * 60 * 1000]
    );
    if (blockCheck) {
      return jsonError(res, 429, "Too many incorrect attempts. Please try again after 30 minutes.");
    }

    const code = createOtpCode();
    const codeHash = hashOtp(code);
    const expiresAt = now + Number(OTP_EXPIRY_MINUTES) * 60 * 1000;

    await run(
      `INSERT INTO otp_challenges (email, code_hash, expires_at, attempts, verified, created_at)
       VALUES (?, ?, ?, 0, 0, ?)`,
      [email, codeHash, expiresAt, now]
    );

    if (resend && RESEND_FROM_EMAIL) {
      const sendResult = await resend.emails.send({
        from: RESEND_FROM_EMAIL,
        to: email,
        subject: `${RESEND_AUDIENCE_NAME} email verification code`,
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111827">
            <h2 style="margin-bottom:8px">Verify Your Email</h2>
            <p>Your one-time verification code is:</p>
            <p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:12px 0">${code}</p>
            <p>This code expires in ${OTP_EXPIRY_MINUTES} minutes.</p>
            <p>If you did not request this, you can ignore this email.</p>
          </div>
        `
      });

      if (sendResult && sendResult.error) {
        console.error("Resend provider error:", sendResult.error);
        return jsonError(
          res,
          502,
          sendResult.error.message || "Email provider rejected the message."
        );
      }

      return res.json({
        message: "Verification code sent.",
        providerMessageId: sendResult && sendResult.data ? sendResult.data.id : null
      });
    }

    console.log(`[DEV OTP] ${email} -> ${code}`);
    return res.json({
      message: "Verification code sent.",
      providerMessageId: null
    });
  } catch (error) {
    console.error("OTP send error:", error);
    return jsonError(
      res,
      500,
      error && error.message ? error.message : "Could not send verification code right now."
    );
  }
});

app.post("/api/auth/otp/verify", authLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const code = String(req.body.code || "").trim();

    if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return jsonError(res, 400, "Invalid email or verification code format.");
    }

    const now = Date.now();
    const blockCheck = await get(
      `SELECT created_at FROM otp_challenges
       WHERE email = ? AND attempts >= 3 AND created_at > ?
       ORDER BY id DESC LIMIT 1`,
      [email, now - 30 * 60 * 1000]
    );
    if (blockCheck) {
      return jsonError(res, 429, "Too many incorrect attempts. Please try again after 30 minutes.");
    }

    const challenge = await get(
      `SELECT * FROM otp_challenges
       WHERE email = ? AND verified = 0 AND expires_at > ?
       ORDER BY id DESC
       LIMIT 1`,
      [email, now]
    );

    if (!challenge) {
      return jsonError(res, 400, "No active verification challenge found.");
    }

    if (challenge.attempts >= 3) {
      return jsonError(res, 429, "Too many incorrect attempts. Please try again after 30 minutes.");
    }

    const incomingHash = hashOtp(code);
    if (incomingHash !== challenge.code_hash) {
      const nextAttempts = challenge.attempts + 1;
      await run(`UPDATE otp_challenges SET attempts = ? WHERE id = ?`, [nextAttempts, challenge.id]);
      if (nextAttempts >= 3) {
        return jsonError(res, 429, "Too many incorrect attempts. Please try again after 30 minutes.");
      }
      return jsonError(res, 400, `Incorrect verification code. You have ${3 - nextAttempts} attempts remaining.`);
    }

    await run(`UPDATE otp_challenges SET verified = 1 WHERE id = ?`, [challenge.id]);

    const signupProofToken = jwt.sign(
      {
        email,
        challengeId: challenge.id,
        scope: "signup-proof"
      },
      JWT_SECRET,
      { expiresIn: JWT_SIGNUP_PROOF_EXPIRY }
    );

    return res.json({ message: "Email verified.", signupProofToken });
  } catch (error) {
    console.error("OTP verify error:", error);
    return jsonError(res, 500, "Could not verify code right now.");
  }
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  try {
    const {
      signupProofToken,
      accountType,
      firstName,
      lastName,
      regNo,
      department,
      programOrUnit,
      yearOrDesignation,
      email,
      username,
      password
    } = req.body;

    const requireEmailOtp = String(REQUIRE_EMAIL_OTP).toLowerCase() === "true";

    const normalizedEmail = String(email || "").trim().toLowerCase();
    const normalizedUsername = String(username || "").trim().toLowerCase();

    if (requireEmailOtp) {
      if (!signupProofToken) {
        return jsonError(res, 400, "Missing signup proof token.");
      }

      const payload = jwt.verify(signupProofToken, JWT_SECRET);
      if (!payload || payload.scope !== "signup-proof") {
        return jsonError(res, 401, "Invalid signup proof token.");
      }

      if (payload.email !== normalizedEmail) {
        return jsonError(res, 400, "Email does not match verified email.");
      }
    }

    const allowedTypes = ["Student", "Organizer"];
    if (!allowedTypes.includes(accountType)) {
      return jsonError(res, 400, "Account type must be Student or Organizer.");
    }

    if (!isValidEmail(normalizedEmail)) {
      return jsonError(res, 400, "Invalid email.");
    }

    if (!isValidUsername(normalizedUsername)) {
      return jsonError(res, 400, "Invalid username format.");
    }

    const pwd = String(password || "");
    const hasUppercase = /[A-Z]/.test(pwd);
    const hasLowercase = /[a-z]/.test(pwd);
    const hasNumber = /[0-9]/.test(pwd);
    const hasSpecial = /[!@#$%^&*(),.?":{}|<>]/.test(pwd);

    if (pwd.length < 8 || !hasUppercase || !hasLowercase || !hasNumber || !hasSpecial) {
      return jsonError(res, 400, "Password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, one number, and one special character.");
    }

    if (!firstName || !lastName || !regNo || !department || !programOrUnit || !yearOrDesignation) {
      return jsonError(res, 400, "Missing required profile fields.");
    }

    const existingByEmail = await get(`SELECT id FROM users WHERE email = ?`, [normalizedEmail]);
    if (existingByEmail) {
      return jsonError(res, 409, "An account with this email already exists.");
    }

    const existingByUsername = await get(`SELECT id FROM users WHERE username = ?`, [normalizedUsername]);
    if (existingByUsername) {
      return jsonError(res, 409, "This username is already taken.");
    }

    const passwordHash = await bcrypt.hash(String(password), 12);

    const insertResult = await run(
      `INSERT INTO users (
        account_type, first_name, last_name, reg_no, department,
        program_or_unit, year_or_designation, email, username, password_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id`,
      [
        accountType,
        String(firstName).trim(),
        String(lastName).trim(),
        String(regNo).trim(),
        String(department).trim(),
        String(programOrUnit).trim(),
        String(yearOrDesignation).trim(),
        normalizedEmail,
        normalizedUsername,
        passwordHash,
        Date.now()
      ]
    );

    const userId = insertResult?.lastID;
    if (!userId) {
      return jsonError(res, 500, "Could not finalize account creation.");
    }

    const token = jwt.sign(
      {
        userId,
        email: normalizedEmail,
        username: normalizedUsername,
        scope: "session"
      },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.status(201).json({
      message: "Account created successfully.",
      token,
      user: {
        id: userId,
        email: normalizedEmail,
        username: normalizedUsername,
        firstName: String(firstName).trim(),
        lastName: String(lastName).trim(),
        accountType
      }
    });
  } catch (error) {
    if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
      return jsonError(res, 401, "Signup verification expired. Verify email again.");
    }

    console.error("Register error:", error);
    return jsonError(res, 500, "Could not create account right now.");
  }
});

app.post("/api/auth/signin", authLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    if (!isValidEmail(email) || !password) {
      return jsonError(res, 400, "Invalid sign-in credentials.");
    }

    const user = await get(`SELECT * FROM users WHERE email = ?`, [email]);
    if (!user) {
      return jsonError(res, 401, "Invalid sign-in credentials.");
    }

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      return jsonError(res, 401, "Invalid sign-in credentials.");
    }

    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        username: user.username,
        scope: "session"
      },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.json({
      message: "Signed in successfully.",
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        accountType: user.account_type
      }
    });
  } catch (error) {
    console.error("Sign-in error:", error);
    if (process.env.NODE_ENV === 'development') {
      return res.status(500).json({ message: 'Could not sign in right now.', error: String(error && error.message), stack: String(error && error.stack) });
    }
    return jsonError(res, 500, "Could not sign in right now.");
  }
});

app.get("/api/auth/me", async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, email, username, first_name, last_name, account_type
       FROM users
       WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "Session no longer valid.");
    }

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        accountType: user.account_type
      }
    });
  } catch (error) {
    console.error("Profile fetch error:", error);
    return jsonError(res, 500, "Could not fetch profile right now.");
  }
});

// ============ User Profile Endpoints ============
app.get("/api/profile", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT
        id,
        account_type AS accountType,
        first_name AS firstName,
        last_name AS lastName,
        reg_no AS regNo,
        department,
        program_or_unit AS programOrUnit,
        year_or_designation AS yearOrDesignation,
        email,
        username,
        created_at AS createdAt
       FROM users
       WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    return res.json({ user });
  } catch (error) {
    console.error("Get profile error:", error);
    return jsonError(res, 500, "Could not fetch profile right now.");
  }
});

app.patch("/api/profile", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const {
      firstName,
      lastName,
      department,
      programOrUnit,
      yearOrDesignation
    } = req.body;

    const user = await get(`SELECT id FROM users WHERE id = ?`, [session.userId]);
    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    const updates = [];
    const values = [];

    if (firstName !== undefined) {
      updates.push("first_name = ?");
      values.push(String(firstName).trim());
    }

    if (lastName !== undefined) {
      updates.push("last_name = ?");
      values.push(String(lastName).trim());
    }

    if (department !== undefined) {
      updates.push("department = ?");
      values.push(String(department).trim());
    }

    if (programOrUnit !== undefined) {
      updates.push("program_or_unit = ?");
      values.push(String(programOrUnit).trim());
    }

    if (yearOrDesignation !== undefined) {
      updates.push("year_or_designation = ?");
      values.push(String(yearOrDesignation).trim());
    }

    if (updates.length === 0) {
      return jsonError(res, 400, "No fields to update.");
    }

    values.push(session.userId);

    await run(
      `UPDATE users SET ${updates.join(", ")} WHERE id = ?`,
      values
    );

    return res.json({ message: "Profile updated successfully." });
  } catch (error) {
    console.error("Update profile error:", error);
    return jsonError(res, 500, "Could not update profile right now.");
  }
});

// ============ Event Details Endpoint ============
app.get("/api/events/:id", async (req, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return jsonError(res, 400, "Invalid event id.");
    }

    const event = await get(
      `SELECT
        id,
        title,
        event_type AS eventType,
        department,
        date,
        time,
        location,
        description,
        event_price AS price,
        max_team_size AS maxTeamSize,
        poster_image AS posterImage,
        poster_image AS image,
        approval_status AS approvalStatus,
        created_by AS createdBy,
        created_at AS createdAt
       FROM events
       WHERE id = ? AND approval_status = 'Approved'`,
      [eventId]
    );

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    const registrationCount = await get(
      `SELECT COUNT(*) AS count FROM event_registrations WHERE event_id = ?`,
      [eventId]
    );

    return res.json({
      event: {
        ...event,
        registrations: registrationCount?.count || 0
      }
    });
  } catch (error) {
    console.error("Get event error:", error);
    return jsonError(res, 500, "Could not fetch event right now.");
  }
});

// ============ Registration Cancellation Endpoint ============
app.delete("/api/me/registrations/:id", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const registrationId = Number(req.params.id);
    if (!Number.isInteger(registrationId) || registrationId <= 0) {
      return jsonError(res, 400, "Invalid registration id.");
    }

    const registration = await get(
      `SELECT id, user_id AS userId, event_id AS eventId FROM event_registrations WHERE id = ?`,
      [registrationId]
    );

    if (!registration) {
      return jsonError(res, 404, "Registration not found.");
    }

    if (registration.userId !== session.userId) {
      return jsonError(res, 403, "You can only cancel your own registrations.");
    }

    const event = await get(
      `SELECT date FROM events WHERE id = ?`,
      [registration.eventId]
    );

    if (event && event.date) {
      try {
        const eventDate = new Date(event.date);
        const today = new Date();
        eventDate.setHours(0, 0, 0, 0);
        today.setHours(0, 0, 0, 0);

        if (eventDate <= today) {
          return jsonError(res, 410, "Cannot cancel registration for events that have started.");
        }
      } catch (_dateError) {
        // Continue if date parsing fails
      }
    }

    await run(
      `DELETE FROM event_registrations WHERE id = ? AND user_id = ?`,
      [registrationId, session.userId]
    );

    return res.json({ message: "Registration cancelled successfully." });
  } catch (error) {
    console.error("Cancel registration error:", error);
    return jsonError(res, 500, "Could not cancel registration right now.");
  }
});

// ============ Payment Endpoints ============
app.post("/api/payments/create-intent", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const user = await get(
      `SELECT id, email, first_name, last_name FROM users WHERE id = ?`,
      [session.userId]
    );

    if (!user) {
      return jsonError(res, 401, "User not found.");
    }

    const { amount, currency = "USD", eventId, description } = req.body;

    if (!amount || amount <= 0) {
      return jsonError(res, 400, "Invalid payment amount.");
    }

    if (!eventId) {
      return jsonError(res, 400, "Event ID is required.");
    }

    const event = await get(
      `SELECT id, title FROM events WHERE id = ? AND approval_status = 'Approved'`,
      [eventId]
    );

    if (!event) {
      return jsonError(res, 404, "Event not found.");
    }

    // TODO: Integrate with Stripe API
    // For now, return a mock response
    const paymentIntentId = `pi_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    return res.json({
      paymentIntentId,
      amount,
      currency,
      status: "requires_payment_method",
      clientSecret: `${paymentIntentId}_secret_${Math.random().toString(36).substr(2, 20)}`,
      message: "Payment intent created successfully."
    });
  } catch (error) {
    console.error("Create payment intent error:", error);
    return jsonError(res, 500, "Could not create payment intent right now.");
  }
});

app.post("/api/payments/confirm", authLimiter, async (req, res) => {
  try {
    const session = getSessionPayload(req);
    if (!session || !session.userId) {
      return jsonError(res, 401, "Unauthorized.");
    }

    const { paymentIntentId, registrationId } = req.body;

    if (!paymentIntentId || !registrationId) {
      return jsonError(res, 400, "Missing payment intent or registration id.");
    }

    const registration = await get(
      `SELECT id, user_id, event_id, payment_path FROM event_registrations WHERE id = ? AND user_id = ?`,
      [registrationId, session.userId]
    );

    if (!registration) {
      return jsonError(res, 404, "Registration not found.");
    }

    // TODO: Verify payment with Stripe
    // For now, mark as confirmed
    await run(
      `UPDATE event_registrations SET payment_path = ? WHERE id = ?`,
      [paymentIntentId, registrationId]
    );

    return res.json({
      message: "Payment confirmed successfully.",
      registration: {
        id: registration.id,
        eventId: registration.event_id,
        paymentPath: paymentIntentId
      }
    });
  } catch (error) {
    console.error("Confirm payment error:", error);
    return jsonError(res, 500, "Could not confirm payment right now.");
  }
});

// ============ Admin Dashboard Stats Endpoint ============
app.get("/api/admin/stats", adminLimiter, requireDeveloper, async (_req, res) => {
  try {
    const totalUsers = await get(`SELECT COUNT(*) AS count FROM users`);
    const totalStudents = await get(`SELECT COUNT(*) AS count FROM users WHERE account_type = 'Student'`);
    const totalOrganizers = await get(`SELECT COUNT(*) AS count FROM users WHERE account_type = 'Organizer'`);
    const totalEvents = await get(`SELECT COUNT(*) AS count FROM events`);
    const approvedEvents = await get(`SELECT COUNT(*) AS count FROM events WHERE approval_status = 'Approved'`);
    const pendingEvents = await get(`SELECT COUNT(*) AS count FROM events WHERE approval_status = 'Pending'`);
    const rejectedEvents = await get(`SELECT COUNT(*) AS count FROM events WHERE approval_status = 'Rejected'`);
    const deletionRequests = await get(`SELECT COUNT(*) AS count FROM events WHERE delete_requested_at IS NOT NULL`);
    const totalRegistrations = await get(`SELECT COUNT(*) AS count FROM event_registrations`);

    const eventsByDepartment = await all(
      `SELECT department, COUNT(*) AS count FROM events GROUP BY department ORDER BY count DESC`
    );

    const eventsByType = await all(
      `SELECT event_type AS eventType, COUNT(*) AS count FROM events GROUP BY event_type ORDER BY count DESC`
    );

    const registrationsByStatus = await all(
      `SELECT e.approval_status AS status, COUNT(r.id) AS count
       FROM events e
       LEFT JOIN event_registrations r ON r.event_id = e.id
       GROUP BY e.approval_status`
    );

    const recentEvents = await all(
      `SELECT
        id,
        title,
        event_type AS eventType,
        approval_status AS approvalStatus,
        created_at AS createdAt,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = events.id) AS registrationCount
       FROM events
       ORDER BY created_at DESC
       LIMIT 10`
    );

    return res.json({
      users: {
        total: totalUsers?.count || 0,
        students: totalStudents?.count || 0,
        organizers: totalOrganizers?.count || 0
      },
      events: {
        total: totalEvents?.count || 0,
        approved: approvedEvents?.count || 0,
        pending: pendingEvents?.count || 0,
        rejected: rejectedEvents?.count || 0,
        deletionRequests: deletionRequests?.count || 0,
        byDepartment: eventsByDepartment || [],
        byType: eventsByType || []
      },
      registrations: {
        total: totalRegistrations?.count || 0,
        byStatus: registrationsByStatus || []
      },
      recentEvents: recentEvents || []
    });
  } catch (error) {
    console.error("Admin stats error:", error);
    return jsonError(res, 500, "Could not fetch admin statistics right now.");
  }
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Auth API listening on http://127.0.0.1:${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Failed to initialize database:", error);
    process.exit(1);
  });
