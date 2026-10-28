import { PageBody, PageHeader } from "../components/ui";

export default function OverviewPage() {
  return (
    <>
      <PageHeader title="概览" />
      <PageBody>
        <p className="muted">概览页建设中，节点、账号与用量的汇总将在这里呈现。</p>
      </PageBody>
    </>
  );
}
