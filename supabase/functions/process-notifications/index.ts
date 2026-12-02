import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleNotificationRequest } from '../_shared/notification-handler.ts';

Deno.serve(request => handleNotificationRequest(request, name => Deno.env.get(name),
  (url, serviceRoleKey) => createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }),
));
