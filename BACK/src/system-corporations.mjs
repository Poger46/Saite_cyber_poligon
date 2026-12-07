export const systemCorporations = Object.freeze([
  { name: "АО «Северный Контур»", code: "NORD", sector: "финансово-информационный контур" },
  { name: "Орбита Телеком", code: "ORBIT", sector: "телекоммуникационная сеть" },
  { name: "Бастион Энерго", code: "BASTION", sector: "энергетическая инфраструктура" },
  { name: "Гелиос Исследования", code: "HELIOS", sector: "исследовательский комплекс" },
  { name: "Меридиан Логистика", code: "MERIDIAN", sector: "логистическая платформа" },
]);

export const infrastructureTemplate = Object.freeze([
  { key: "gateway", name: "Пограничный шлюз", type: "INFRASTRUCTURE", difficulty: 1, gateway: true },
  { key: "dmz-firewall", parent: "gateway", name: "Межсетевой экран DMZ", type: "INFRASTRUCTURE", difficulty: 1, zone: "DMZ" },
  { key: "dmz-waf", parent: "gateway", name: "Веб-экран DMZ", type: "INFRASTRUCTURE", difficulty: 2, zone: "DMZ" },
  { key: "dmz-vpn", parent: "gateway", name: "VPN-концентратор", type: "INFRASTRUCTURE", difficulty: 2, zone: "DMZ" },
  { key: "dmz-mail", parent: "gateway", name: "Почтовый релей", type: "INFORMATION", difficulty: 1, zone: "DMZ" },
  { key: "core-dns", parent: "dmz-firewall", name: "Внутренний DNS", type: "INFORMATION", difficulty: 2, zone: "CORE" },
  { key: "core-lb", parent: "dmz-waf", name: "Балансировщик приложений", type: "INFRASTRUCTURE", difficulty: 2, zone: "CORE" },
  { key: "core-monitor", parent: "dmz-firewall", name: "Сервер мониторинга", type: "INFORMATION", difficulty: 2, zone: "CORE" },
  { key: "core-log", parent: "dmz-firewall", name: "Центральный журнал", type: "ARCHIVE", difficulty: 3, zone: "CORE" },
  { key: "core-idm", parent: "dmz-vpn", name: "Служба идентификации", type: "CLASSIFIED", difficulty: 3, zone: "CORE" },
  { key: "app-web-1", parent: "core-lb", name: "Веб-приложение 01", type: "INFORMATION", difficulty: 2, zone: "APPLICATION" },
  { key: "app-web-2", parent: "core-lb", name: "Веб-приложение 02", type: "INFORMATION", difficulty: 2, zone: "APPLICATION" },
  { key: "app-api-1", parent: "core-lb", name: "API-шлюз 01", type: "INFRASTRUCTURE", difficulty: 3, zone: "APPLICATION" },
  { key: "app-api-2", parent: "core-lb", name: "API-шлюз 02", type: "INFRASTRUCTURE", difficulty: 3, zone: "APPLICATION" },
  { key: "app-jobs", parent: "core-dns", name: "Планировщик заданий", type: "COMPONENTS", difficulty: 3, zone: "APPLICATION" },
  { key: "app-mq", parent: "core-dns", name: "Очередь сообщений", type: "COMPONENTS", difficulty: 3, zone: "APPLICATION" },
  { key: "data-primary", parent: "app-api-1", name: "Основная база данных", type: "CLASSIFIED", difficulty: 4, zone: "DATA" },
  { key: "data-replica", parent: "data-primary", name: "Реплика базы данных", type: "ARCHIVE", difficulty: 3, zone: "DATA" },
  { key: "data-cache", parent: "app-api-2", name: "Кластер кэша", type: "INFORMATION", difficulty: 3, zone: "DATA" },
  { key: "data-files", parent: "app-web-1", name: "Файловое хранилище", type: "COMPONENTS", difficulty: 3, zone: "DATA" },
  { key: "data-archive", parent: "data-files", name: "Долговременный архив", type: "ARCHIVE", difficulty: 4, zone: "DATA" },
  { key: "data-wallet", parent: "app-api-1", name: "Расчётный узел", type: "WALLET", difficulty: 4, zone: "DATA" },
  { key: "sec-siem", parent: "core-log", name: "SIEM-коррелятор", type: "RESEARCH", difficulty: 4, zone: "SECURE" },
  { key: "sec-hsm", parent: "core-idm", name: "Криптографический модуль", type: "WALLET", difficulty: 5, zone: "SECURE" },
  { key: "sec-backup", parent: "data-archive", name: "Изолированная резервная копия", type: "ARCHIVE", difficulty: 4, zone: "SECURE" },
  { key: "sec-research", parent: "app-jobs", name: "Исследовательская лаборатория", type: "RESEARCH", difficulty: 4, zone: "SECURE" },
  { key: "sec-classified", parent: "sec-hsm", name: "Секретное хранилище", type: "CLASSIFIED", difficulty: 5, zone: "RESTRICTED" },
  { key: "sec-components", parent: "app-mq", name: "Склад редких компонентов", type: "COMPONENTS", difficulty: 4, zone: "RESTRICTED" },
  { key: "sec-decoy", parent: "dmz-waf", name: "Ложный управляющий узел", type: "DECOY", difficulty: 5, zone: "DECEPTION" },
  { key: "control-core", parent: "sec-classified", name: "Центр управления", type: "CLASSIFIED", difficulty: 5, zone: "RESTRICTED" },
]);

const rewardProfiles = Object.freeze({
  INFORMATION: { rewardType: "INTELLIGENCE", creditsPerLevel: 180, experiencePerLevel: 55, artifact: "Фрагмент разведданных" },
  WALLET: { rewardType: "CREDITS", creditsPerLevel: 520, experiencePerLevel: 35, artifact: "Финансовый пакет" },
  CLASSIFIED: { rewardType: "CLASSIFIED_DATA", creditsPerLevel: 300, experiencePerLevel: 85, artifact: "Засекреченное досье" },
  COMPONENTS: { rewardType: "COMPONENTS", creditsPerLevel: 220, experiencePerLevel: 50, artifact: "Компонент улучшения" },
  RESEARCH: { rewardType: "RESEARCH_DATA", creditsPerLevel: 240, experiencePerLevel: 90, artifact: "Исследовательский модуль" },
  INFRASTRUCTURE: { rewardType: "INFRASTRUCTURE", creditsPerLevel: 280, experiencePerLevel: 60, artifact: "Ресурс инфраструктуры" },
  ARCHIVE: { rewardType: "ARCHIVE_DATA", creditsPerLevel: 320, experiencePerLevel: 70, artifact: "Архивный фрагмент" },
  DECOY: { rewardType: "SPECIAL_PRIZE", creditsPerLevel: 200, experiencePerLevel: 100, artifact: "Специальный приз организатора" },
});

export function rewardForSystemNode(corporation, node) {
  const profile = rewardProfiles[node.type];
  if (!profile) throw new Error(`Unknown reward profile for ${node.type}`);
  const restrictedBonus = node.zone === "RESTRICTED" ? 500 : 0;
  const components = node.type === "COMPONENTS" ? Array.from({ length: Math.max(1, Math.ceil(node.difficulty / 2)) }, (_, index) => `${corporation.code}-MODULE-${node.difficulty}-${index + 1}`) : [];
  return {
    credits: profile.creditsPerLevel * node.difficulty + restrictedBonus,
    experience: profile.experiencePerLevel * node.difficulty,
    rewardType: profile.rewardType,
    description: `${profile.artifact}: ${corporation.sector}, ${node.name.toLowerCase()}`,
    terminalRequired: node.type === "DECOY",
    components,
    artifact: profile.artifact,
    sector: corporation.sector,
    difficulty: node.difficulty,
  };
}

export function validateSystemInfrastructure() {
  const keys = new Set();
  for (const node of infrastructureTemplate) {
    if (keys.has(node.key)) throw new Error(`Duplicate infrastructure key: ${node.key}`);
    if (node.parent && !keys.has(node.parent)) throw new Error(`Unknown or forward parent ${node.parent} for ${node.key}`);
    if (!Number.isInteger(node.difficulty) || node.difficulty < 1 || node.difficulty > 5) throw new Error(`Invalid difficulty for ${node.key}`);
    keys.add(node.key);
  }
  if (infrastructureTemplate.length !== 30) throw new Error(`Expected 30 nodes, got ${infrastructureTemplate.length}`);
  if (infrastructureTemplate.filter((node) => node.gateway).length !== 1) throw new Error("Each system corporation requires exactly one public gateway");
  return true;
}
