-- Restrict get_invite_by_token to the server.
--
-- The app calls this function only from app/api/invite/[token]/route.ts,
-- using the service role. Browser roles don't need it.
--
-- PUBLIC must be included: Postgres grants EXECUTE on new functions to PUBLIC,
-- and anon and authenticated inherit it.
--
-- Invitations, tokens and expiry dates are unchanged. Safe to re-run.
-- Run it again if invite_policies.sql is ever re-applied, or if the function
-- is dropped and recreated (Supabase's default privileges grant access again).

revoke execute on function public.get_invite_by_token(text) from public, anon, authenticated;
grant execute on function public.get_invite_by_token(text) to service_role;
