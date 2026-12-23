import { ActivityLog } from "./activity";
import { ApprovalService } from "./approvals/service";
import { seedLocalAccounts } from "./auth";
import { MorningBriefService } from "./briefs/service";
import { ChatService } from "./chat/service";
import { loadConfig, type XeeraConfig } from "./config";
import { resolveMasterKey } from "./crypto";
import { SqliteXeeraDb, type XeeraDb } from "./db";
import { DiscoveryService } from "./discovery/service";
import { IntegrationStore } from "./integrations/store";
import { UserMemoryService } from "./memory/service";
import { MissionService } from "./missions/service";
import { PostgresDb } from "./pgDb";
import { ScheduleService } from "./schedules/service";
import { TalentService } from "./talent/service";
import { OutboxWorker } from "./worker/worker";

export interface AppServices {
  config: XeeraConfig;
  db: XeeraDb;
  integrations: IntegrationStore;
  missions: MissionService;
  approvals: ApprovalService;
  activity: ActivityLog;
  memory: UserMemoryService;
  talent: TalentService;
  briefs: MorningBriefService;
  schedules: ScheduleService;
  chat: ChatService;
  discovery: DiscoveryService;
  worker: OutboxWorker;
  dispose: () => Promise<void>;
}

export interface CreateServicesOptions {
  config?: Partial<XeeraConfig>;
  startWorker?: boolean;
  seed?: boolean;
}

export async function createServices(options: CreateServicesOptions = {}): Promise<AppServices> {
  const config = loadConfig(options.config);
  if (config.nodeEnv === "production" && !config.masterKey) {
    throw new Error("XEERA_MASTER_KEY must be set when NODE_ENV=production; refusing to use a local key file.");
  }
  const masterKey = resolveMasterKey(config.dataDir, config.masterKey);
  const db: XeeraDb = config.databaseUrl
    ? new PostgresDb(config.databaseUrl, { ssl: config.databaseSsl, singleConnection: config.databaseSingleConnection })
    : new SqliteXeeraDb(config.dbPath);
  if (options.seed ?? config.seedAccounts) await seedLocalAccounts(db, config.seedPassword);

  const activity = new ActivityLog(db);
  const memory = new UserMemoryService(db);
  const integrations = new IntegrationStore(db, config, masterKey);
  const missions = new MissionService(db, config, integrations);
  missions.setActivity(activity);
  const approvals = new ApprovalService(db, config, integrations);
  const talent = new TalentService(db, config, integrations, activity);
  const briefs = new MorningBriefService(db, config, talent, missions, approvals, integrations, activity);
  const schedules = new ScheduleService(db, activity);
  const chat = new ChatService(db, config, integrations, missions, talent, schedules, activity, approvals, memory);
  schedules.setRunner(async (input) => {
    if (input.kind === "morning_brief") {
      const result = await briefs.runForUser({
        organizationId: input.organizationId,
        userId: input.userId,
        scheduleId: input.scheduleId,
      });
      return { conversation_id: result.conversation_id, summary: result.summary };
    }
    return await chat.runPrompt(input.organizationId, input.userId, input.prompt, input.title, { kind: input.kind });
  });
  const discovery = new DiscoveryService(db, config, masterKey, integrations, chat, activity);
  const worker = new OutboxWorker(db, config, missions, approvals, schedules);

  if ((options.startWorker ?? config.worker.enabled) === true) worker.start();

  return {
    config,
    db,
    integrations,
    missions,
    approvals,
    activity,
    memory,
    talent,
    briefs,
    schedules,
    chat,
    discovery,
    worker,
    dispose: async () => {
      worker.stop();
      try { await Promise.resolve(db.close()); } catch { /* ignore */ }
    },
  };
}
