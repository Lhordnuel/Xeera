import { ActivityLog } from "./activity";
import { ApprovalService } from "./approvals/service";
import { seedLocalAccounts } from "./auth";
import { ChatService } from "./chat/service";
import { loadConfig, type XeeraConfig } from "./config";
import { resolveMasterKey } from "./crypto";
import { XeeraDb } from "./db";
import { IntegrationStore } from "./integrations/store";
import { MissionService } from "./missions/service";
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
  talent: TalentService;
  schedules: ScheduleService;
  chat: ChatService;
  worker: OutboxWorker;
  dispose: () => void;
}

export interface CreateServicesOptions {
  config?: Partial<XeeraConfig>;
  startWorker?: boolean;
  seed?: boolean;
}

export function createServices(options: CreateServicesOptions = {}): AppServices {
  const config = loadConfig(options.config);
  if (config.nodeEnv === "production" && !config.masterKey) {
    throw new Error("XEERA_MASTER_KEY must be set when NODE_ENV=production; refusing to use a local key file.");
  }
  const masterKey = resolveMasterKey(config.dataDir, config.masterKey);
  const db = new XeeraDb(config.dbPath);
  if (options.seed ?? config.seedAccounts) seedLocalAccounts(db, config.seedPassword);

  const activity = new ActivityLog(db);
  const integrations = new IntegrationStore(db, config, masterKey);
  const missions = new MissionService(db, config, integrations);
  missions.setActivity(activity);
  const approvals = new ApprovalService(db, config, integrations);
  const talent = new TalentService(db, config, integrations, activity);
  const schedules = new ScheduleService(db, activity);
  const chat = new ChatService(db, config, integrations, missions, talent, schedules, activity);
  schedules.setRunner((input) => chat.runPrompt(input.organizationId, input.userId, input.prompt, input.title));
  const worker = new OutboxWorker(db, config, missions, approvals, schedules);

  if ((options.startWorker ?? config.worker.enabled) === true) worker.start();

  return {
    config,
    db,
    integrations,
    missions,
    approvals,
    activity,
    talent,
    schedules,
    chat,
    worker,
    dispose: () => {
      worker.stop();
      db.close();
    },
  };
}
