import { Injectable } from "@nestjs/common";
import { AppConfig, loadConfig } from "./config";

@Injectable()
export class ConfigService {
  readonly values: AppConfig = loadConfig();
}
