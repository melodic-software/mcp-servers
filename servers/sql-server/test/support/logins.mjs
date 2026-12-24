export const READER = {
  type: "sql-login",
  user: { env: "R_USER" },
  password: { env: "R_PASSWORD" },
};
export const WRITER = {
  type: "sql-login",
  user: { env: "W_USER" },
  password: { env: "W_PASSWORD" },
};
