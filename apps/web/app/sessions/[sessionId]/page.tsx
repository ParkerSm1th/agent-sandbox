import Workspace from "../../../components/workspace";

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export default async function SessionPage({ params }: { params: Promise<{ sessionId: string }> }) {
  const resolved = await params;
  return <Workspace initialSessionId={safeDecode(resolved.sessionId)} />;
}
