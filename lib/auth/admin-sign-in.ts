export function adminSignInHref(returnTo: string) {
  return `/api/auth/google/start?scope=admin&return_to=${encodeURIComponent(returnTo)}`;
}
