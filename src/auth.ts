import { GoogleAuth } from "google-auth-library";

const auth = new GoogleAuth({
  scopes: ["https://www.googleapis.com/auth/cloud-platform"],
});

export async function getAccessToken(): Promise<string> {
  const token = await auth.getAccessToken();
  if (!token) {
    throw new Error(
      "Failed to obtain Google Cloud access token. Run `gcloud auth application-default login`."
    );
  }
  return token;
}
