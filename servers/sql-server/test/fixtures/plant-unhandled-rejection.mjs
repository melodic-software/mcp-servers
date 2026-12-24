if (process.env.PLANT_FAULT === "1") {
  setTimeout(async () => {
    throw new Error("a planted fault with text the log must not repeat");
  }, 200);
}
