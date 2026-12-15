-- Optional physical cleanup of retired subscription-generation data.
-- Do not modify the existing users, sessions, or active display settings.
DROP TABLE IF EXISTS subscription_prefixes;
DELETE FROM settings WHERE key IN ('shadowrocket_use_base64','home_show_generate_button','home_show_subscription_link_button','ipv6_mapping');
