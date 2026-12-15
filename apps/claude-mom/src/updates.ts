/**
 * 应用版本查询。个人定制 Fork 已禁用上游 Tauri 自动更新，避免拉取原作者 Release 覆盖本地定制。
 */
import { getVersion } from "@tauri-apps/api/app";

export async function currentVersion(): Promise<string> {
  try {
    return await getVersion();
  } catch {
    return "";
  }
}
