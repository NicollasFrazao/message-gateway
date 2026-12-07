/** Every channel a message can travel by, in the order the API lists them. */
export const CHANNELS = [
  'email',
  'sms',
  'push',
] as const;

/** How a message travels: by e-mail, by SMS or as a push notification. */
export type Channel = typeof CHANNELS[number];
