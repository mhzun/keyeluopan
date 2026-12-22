// 分发用脱敏种子：不含任何个人数据；用户首次登录后由同步填充真实数据。
export const SEED_COLLECTED_AT = 0;

export const SEED_STATE = {
  "schemaVersion": 1,
  "seededAt": null,
  "syncedAt": null,
  "attemptedAt": null,
  "sources": {
    "yuketang": {
      "status": "seed",
      "at": null,
      "message": "",
      "warnings": []
    },
    "chaoxing": {
      "status": "seed",
      "at": null,
      "message": "",
      "warnings": []
    }
  },
  "user": {
    "name": "",
    "schoolNumber": "",
    "school": ""
  },
  "platforms": {
    "yuketang": {
      "platform": "yuketang",
      "account": null,
      "courses": []
    },
    "chaoxing": {
      "platform": "chaoxing",
      "account": null,
      "courses": []
    }
  },
  "ignored": [],
  "knownPending": [],
  "settings": {
    "autoSyncMinutes": 60,
    "notifications": true,
    "deadlineLeadHours": 72,
    "dailyDigest": true,
    "digestTime": "20:00",
    "theme": "system"
  },
  "syncStatus": {
    "running": false,
    "current": null,
    "message": "",
    "startedAt": null,
    "finishedAt": null,
    "results": null
  },
  "meta": {
    "notifiedDeadlines": {},
    "lastDigestDate": ""
  }
};
