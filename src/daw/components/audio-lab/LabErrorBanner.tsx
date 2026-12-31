import { useLab } from "../../hooks/useLab";

export function LabErrorBanner() {
  const lab = useLab();
  if (!lab.error) return null;
  return (
    <div className="rounded-[3px] border border-[color-mix(in_srgb,#E0784F_38%,transparent)] bg-[color-mix(in_srgb,#E0784F_8%,transparent)] px-3.25 py-2.25 font-mono text-[14.5px] tracking-[0.02em] text-[#E0784F]">
      ⚠ {lab.error}
    </div>
  );
}
