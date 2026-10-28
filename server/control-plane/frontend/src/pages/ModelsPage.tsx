// 模型与额度：模型目录 / 分组 / 额度。客户端设置页同款布局，当前分区写在 ?section=。
import { useAuth } from "../auth";
import CatalogSection from "./models/CatalogSection";
import GroupsSection from "./models/GroupsSection";
import QuotaSection from "./models/QuotaSection";
import { SetLayout, useControlSettings, useSection } from "./models/common";

const ITEMS = [
  { id: "catalog", label: "模型目录" },
  { id: "groups", label: "分组" },
  { id: "quota", label: "额度" },
] as const;
type SectionId = (typeof ITEMS)[number]["id"];

export default function ModelsPage() {
  const { token } = useAuth();
  const [section, setSection] = useSection(ITEMS.map((item) => item.id), "catalog" as SectionId);
  const { settings, setSettings, loadError } = useControlSettings(token);

  return (
    <SetLayout title="模型与额度" items={[...ITEMS]} section={section} onSection={setSection}>
      {loadError && <p className="err sec-err">{loadError}</p>}
      {token && section === "catalog" && <CatalogSection token={token} settings={settings} setSettings={setSettings} />}
      {token && section === "groups" && <GroupsSection token={token} settings={settings} />}
      {token && section === "quota" && <QuotaSection token={token} settings={settings} onSettings={setSettings} />}
    </SetLayout>
  );
}
