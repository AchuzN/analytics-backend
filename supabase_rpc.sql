-- Supabase RPC Function for Dynamic Query Execution
-- Run this in your Supabase SQL Editor

create or replace function run_dynamic_query(query text)
returns json
language plpgsql
as $$
declare
    result json;
begin
    execute format('select json_agg(t) from (%s) t', query)
    into result;
    return result;
end;
$$;
