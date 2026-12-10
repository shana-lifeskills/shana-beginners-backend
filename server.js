require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const cookieParser = require("cookie-parser");
const swaggerUi = require("swagger-ui-express");
const { sequelize } = require("./src/models");
const { errorHandler } = require("./src/middleware/errorHandler");

const authRoutes = require("./src/routes/auth");
const userRoutes = require("./src/routes/users");
const studentRoutes = require("./src/routes/students");
const progressRoutes = require("./src/routes/progress");
const assignmentRoutes = require("./src/routes/moduleAssignments");
const paymentRoutes = require("./src/routes/payments");
const settingsRoutes = require("./src/routes/settings");
const staffRoutes = require("./src/routes/staff");
const taskRoutes = require("./src/routes/tasks");
const paymentReminderRoutes = require("./src/routes/paymentReminders");
const analyticsRoutes = require("./src/routes/analytics");
const curriculumRoutes = require("./src/routes/curriculum");
const messageRoutes = require("./src/routes/messages");
const meetingRoutes = require("./src/routes/meetings");

const cron = require("node-cron");
const paymentReminderService = require("./src/services/paymentReminderService");

let openapiSpec = {};
try {
  openapiSpec = JSON.parse(
    require("fs").readFileSync(
      path.join(__dirname, "docs", "openapi.json"),
      "utf8",
    ),
  );
} catch (err) {
  console.warn("Could not load docs/openapi.json:", err.message);
}

const app = express();
const PORT = process.env.PORT || 3000;

const defaultOrigins = ["http://localhost:3000", "http://localhost:4200"];
const envOrigins = process.env.CLIENT_URL
  ? process.env.CLIENT_URL.split(",").map((s) => s.trim()).filter(Boolean)
  : [];
const clientOrigins = [...new Set([...defaultOrigins, ...envOrigins])];

app.use(
  helmet({
    contentSecurityPolicy: process.env.NODE_ENV === "production",
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || clientOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
  }),
);
app.use(cookieParser());
app.use(morgan("dev"));
// Paystack's webhook signature is computed over the raw body, so this one path
// must see it as an unparsed Buffer — registered ahead of the global JSON
// parser, which skips paths body-parser has already consumed.
app.use("/api/payments/webhook", express.raw({ type: "application/json" }));
app.use(express.json());

app.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, {
    customCss: ".swagger-ui .topbar { display: none }",
  }),
);

app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/progress", progressRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/tasks", taskRoutes);
app.use("/api/payment-reminders", paymentReminderRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/curriculum", curriculumRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/meetings", meetingRoutes);

app.use(errorHandler);

async function start() {
  try {
    await sequelize.authenticate();
    console.log("Database connected successfully.");

    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });

    // Daily at 08:00 server time: renewal nudges for subscriptions nearing or
    // past their expiry, plus the monthly prompt for students who have never
    // subscribed (see paymentReminderService for the windows/dedupe). Renewal
    // is manual, so this run is what keeps subscriptions from lapsing
    // unnoticed. Can also be triggered on demand via POST
    // /api/payment-reminders/run.
    cron.schedule("0 8 * * *", () => {
      paymentReminderService.runAll().catch((err) => {
        console.error("[paymentReminderService] Scheduled run failed:", err);
      });
    });
  } catch (error) {
    console.error("Unable to start server:", error);
    process.exit(1);
  }
}

start();
