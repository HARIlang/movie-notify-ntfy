
import { loadConfig } from "../src/config.js";
import {
  decideProvider,
  defaultProviderState,
  notify,
} from "../src/monitor.js";

async function main() {
  const cfg = loadConfig();

  const provider = cfg.providers.find(
    (item) => item.key === "bookmyshow",
  );

  if (!provider) {
    throw new Error("BookMyShow provider is not configured.");
  }

  const input = {
    kind: "open",
    now: new Date(),
    extract: {
      movie: "Notification Pipeline Test",
      sessionCount: 1,
      cinemaCount: 1,
      showDates: [cfg.targetDate],
      matched: [
        {
          sid: "notification-test-session",
          cinema: "Test Theatre",
          screen: "Test Screen",
          time: "10:00 AM",
          format: "IMAX",
          availability: "AVAILABLE",
          categories: [
            {
              name: "CLASSIC",
              status: "AVAILABLE",
              price: 250,
            },
          ],
        },
      ],
      other: [],
    },
  };

  const result = decideProvider(
    defaultProviderState(),
    input,
    cfg,
    provider,
  );

  if (result.alerts.length === 0) {
    throw new Error(
      "No alert generated. Check the synthetic session and alert rules.",
    );
  }

  for (const alert of result.alerts) {
    console.log("Sending test alert:", alert.title);

    await notify(cfg, alert);

    console.log("Successfully delivered test alert.");
  }

  console.log("Notification pipeline test completed.");
}

main().catch((error) => {
  console.error("Notification test failed:", error.message);
  process.exitCode = 1;
});
