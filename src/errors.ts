export function formatApiError(status: number, body: unknown) {
  const errObj = (body as { error?: Record<string, unknown> })?.error;
  const details = Array.isArray(errObj?.details) ? errObj.details : [];
  let hint: string | undefined;

  if (status === 401) {
    hint =
      "Run `ggl-c auth login` (or `ggl-c auth service-account <key.json>`) to refresh credentials.";
  } else if (status === 403) {
    const serviceDisabled = details.find(
      (d): d is { reason?: string; metadata?: Record<string, string> } =>
        typeof d === "object" &&
        d !== null &&
        (d as { reason?: string }).reason === "SERVICE_DISABLED",
    );
    if (serviceDisabled?.metadata?.service && serviceDisabled.metadata.consumer) {
      const api = serviceDisabled.metadata.service;
      const project = serviceDisabled.metadata.consumer.replace(/^projects\//, "");
      hint = `API is disabled. Enable it with: ggl-c serviceusage services enable --name projects/${project}/services/${api} --wait`;
    } else {
      hint = "Check IAM permissions for the active ADC account or service account.";
    }
  }

  return {
    status,
    ...(hint ? { hint } : {}),
    error: body,
  };
}
