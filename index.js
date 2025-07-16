const express = require("express");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
require("dotenv").config();
const cors = require("cors");
const jwt = require("jsonwebtoken");
const stripe = require("stripe")(process.env.PAYMENT_SECRET_KEY);
const app = express();

const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.fnfwwoo.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0`;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    // await client.connect();
    // console.log("Connected to MongoDB");

    const db = client.db("campDB");
    const campsCollection = db.collection("camps");
    const campsJoinCollection = db.collection("campsJoin");
    const usersCollection = db.collection("users");
    const feedbacksCollection = db.collection("feedback");
    const SECRET_KEY = process.env.JWT_SECRET;

    // jwt token api

    app.post("/jwt", async (req, res) => {
      const { email } = req.body;
      const user = { email };
      const token = jwt.sign(user, SECRET_KEY, { expiresIn: "1h" });
      res.send({ token });
    });

    // JWT Verify Middleware
    const verifyJWT = (req, res, next) => {
      const token = req.headers.authorization?.split(" ")[1];
      if (!token) return res.status(401).send("unauthorized");

      jwt.verify(token, SECRET_KEY, (err, decoded) => {
        if (err) return res.status(403).send("forbidden");
        req.decoded = decoded;
        next();
      });
    };

    // Organizer Verify Middleware
    const verifyOrganizer = async (req, res, next) => {
      const email = req.decoded.email;
      const user = await usersCollection.findOne({ email });
      if (!user || user.role !== "organizer") {
        return res.status(403).send({ message: "forbidden access" });
      }
      next();
    };

    // Step 1: Clean up existing duplicate data
    async function cleanupDuplicates() {
      try {
        const duplicates = await campsJoinCollection
          .aggregate([
            {
              $group: {
                _id: { email: "$email", campId: "$campId" },
                ids: { $push: "$_id" },
                count: { $sum: 1 },
              },
            },
            {
              $match: {
                count: { $gt: 1 },
              },
            },
          ])
          .toArray();

        if (duplicates.length > 0) {
          console.log(
            `Found ${duplicates.length} duplicate entries. Cleaning up...`
          );

          for (const duplicate of duplicates) {
            // Keep the first document and delete others
            const idsToDelete = duplicate.ids.slice(1);
            await campsJoinCollection.deleteMany({
              _id: { $in: idsToDelete.map((id) => new ObjectId(id)) },
            });

            // Update participant count in camps collection
            const campId = duplicate._id.campId;
            const correctCount = await campsJoinCollection.countDocuments({
              campId,
            });
            await campsCollection.updateOne(
              { _id: new ObjectId(campId) },
              { $set: { participants: correctCount } }
            );
          }
          console.log("Duplicate cleanup completed");
        }
      } catch (error) {
        console.error("Error during duplicate cleanup:", error);
      }
    }

    // Step 2: Create unique index after cleanup
    async function ensureIndexes() {
      try {
        await campsJoinCollection.createIndex(
          { email: 1, campId: 1 },
          { unique: true }
        );
        console.log("Unique index created successfully");
      } catch (error) {
        console.error(
          "Index creation failed. There might still be duplicates:",
          error
        );
        await cleanupDuplicates();
        await campsJoinCollection.createIndex(
          { email: 1, campId: 1 },
          { unique: true }
        );
      }
    }

    // Run cleanup and index creation on startup
    await cleanupDuplicates();
    await ensureIndexes();

    // Users API
    app.post("/users", async (req, res) => {
      const userInfo = req.body;
      const existing = await usersCollection.findOne({ email: userInfo.email });
      if (existing) return res.send({ message: "User already exists" });

      const result = await usersCollection.insertOne(userInfo);
      res.send(result);
    });

    app.get("/users/role/:email", async (req, res) => {
      const email = req.params.email;
      const user = await usersCollection.findOne({ email });
      res.send({ role: user?.role || "user" });
    });

    // Camps API
    app.post("/camps", verifyJWT, verifyOrganizer, async (req, res) => {
      const campData = { ...req.body, participants: 0 };
      const result = await campsCollection.insertOne(campData);
      res.send(result);
    });

    app.get("/camps", async (req, res) => {
      const result = await campsCollection
        .find()
        .sort({ participants: -1 })
        .limit(6)
        .toArray();
      res.send(result);
    });

    app.get("/available-camps", async (req, res) => {
      const { search, sort } = req.query;
      let query = {};
      let sortOption = {};

      if (search) {
        query = {
          $or: [
            { campName: { $regex: search, $options: "i" } },
            { location: { $regex: search, $options: "i" } },
            { doctorName: { $regex: search, $options: "i" } },
          ],
        };
      }

      if (sort === "most-registered") {
        sortOption = { participants: -1 };
      } else if (sort === "lowest-fee") {
        sortOption = { fees: 1 };
      } else if (sort === "highest-fee") {
        sortOption = { fees: -1 };
      } else {
        sortOption = { campName: 1 }; // Default alphabetical
      }

      const result = await campsCollection
        .find(query)
        .sort(sortOption)
        .toArray();
      res.send(result);
    });

    app.get("/available-camps/:id", async (req, res) => {
      const result = await campsCollection.findOne({
        _id: new ObjectId(req.params.id),
      });
      res.send(result);
    });

    // Camp Registration API
    app.post("/camps-join", async (req, res) => {
      const data = req.body;
      const { email, campId } = data;
      const session = client.startSession();

      try {
        await session.withTransaction(async () => {
          // Check for existing registration
          const existing = await campsJoinCollection.findOne(
            { email, campId },
            { session }
          );

          if (existing) {
            throw new Error("You have already registered for this camp");
          }

          // Insert new registration
          const registrationData = {
            ...data,
            status: "unpaid",
            confirmationStatus: "Pending",
            registeredAt: new Date(),
          };

          const result = await campsJoinCollection.insertOne(registrationData, {
            session,
          });

          // Update participant count with validation
          const updateResult = await campsCollection.updateOne(
            { _id: new ObjectId(campId) },
            { $inc: { participants: 1 } },
            { session }
          );

          if (updateResult.matchedCount === 0) {
            throw new Error("Camp not found for participant count update");
          }

          res.send({
            success: true,
            insertedId: result.insertedId,
            message: "Registration successful",
          });
        });
      } catch (error) {
        if (error.message.includes("duplicate key")) {
          res.status(400).send({
            success: false,
            message: "You have already registered for this camp",
          });
        } else {
          console.error("Registration error:", error);
          res.status(500).send({
            success: false,
            message: error.message || "Registration failed",
          });
        }
      } finally {
        await session.endSession();
      }
    });

    // Check join status endpoint
    app.get("/check-join-status", async (req, res) => {
      const { email, campId } = req.query;
      if (!email || !campId) {
        return res.status(400).send({ error: "Email and campId are required" });
      }

      try {
        const existing = await campsJoinCollection.findOne({ email, campId });
        res.send({ joined: !!existing });
      } catch (error) {
        console.error("Error checking join status:", error);
        res.status(500).send({ error: "Failed to check join status" });
      }
    });

    // Organizer Dashboard API
    app.get(
      "/organizer-camps",
      verifyJWT,
      verifyOrganizer,
      async (req, res) => {
        const result = await campsCollection
          .find({ organizerEmail: req.query.email })
          .toArray();
        res.send(result);
      }
    );

    app.delete(
      "/delete-camp/:id",
      verifyJWT,
      verifyOrganizer,
      async (req, res) => {
        const result = await campsCollection.deleteOne({
          _id: new ObjectId(req.params.id),
        });
        res.send(result);
      }
    );

    app.patch(
      "/update-camp/:id",
      verifyJWT,
      verifyOrganizer,
      async (req, res) => {
        const { _id, ...updateData } = req.body;
        const result = await campsCollection.updateOne(
          { _id: new ObjectId(req.params.id) },
          { $set: updateData }
        );
        res.send(result);
      }
    );

    app.get(
      "/registered-camps",
      verifyJWT,
      verifyOrganizer,
      async (req, res) => {
        const result = await campsJoinCollection
          .find({ organizerEmail: req.query.email })
          .toArray();
        res.send(result);
      }
    );

    // Participant Dashboard API
    app.get("/participant-analytics", verifyJWT, async (req, res) => {
      const result = await campsJoinCollection
        .find({ email: req.query.email })
        .toArray();
      res.send(result);
    });

    app.get("/user-registered-camps", verifyJWT, async (req, res) => {
      const result = await campsJoinCollection
        .find({ email: req.query.email })
        .toArray();
      res.send(result);
    });

    // Payment API
    app.post("/create-payment-intent", async (req, res) => {
      const { amount } = req.body;
      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(amount * 100), // Convert to cents
        currency: "usd",
      });
      res.send({ clientSecret: paymentIntent.client_secret });
    });

    app.patch("/update-payment-status/:id", async (req, res) => {
      const { status, transactionId } = req.body;
      const result = await campsJoinCollection.updateOne(
        { _id: new ObjectId(req.params.id) },
        { $set: { status, transactionId } }
      );
      res.send(result);
    });

    app.delete("/cancel-registration/:id", verifyJWT, async (req, res) => {
      const registration = await campsJoinCollection.findOne({
        _id: new ObjectId(req.params.id),
      });

      if (!registration) {
        return res.status(404).send({ message: "Registration not found" });
      }

      if (registration.status === "paid") {
        return res
          .status(400)
          .send({ message: "Cannot cancel paid registration" });
      }

      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          // Delete registration
          await campsJoinCollection.deleteOne(
            { _id: new ObjectId(req.params.id) },
            { session }
          );

          // Decrement participant count
          await campsCollection.updateOne(
            { _id: new ObjectId(registration.campId) },
            { $inc: { participants: -1 } },
            { session }
          );
        });
        res.send({ success: true });
      } finally {
        await session.endSession();
      }
    });

    // Feedback API
    app.post("/submit-feedback", async (req, res) => {
      const feedback = {
        ...req.body,
        submittedAt: new Date(),
      };
      const result = await feedbacksCollection.insertOne(feedback);
      res.send(result);
    });

    app.get("/feedbacks", async (req, res) => {
      const result = await feedbacksCollection.find().toArray();
      res.send(result);
    });

    // Profile API
    app.get("/participant-profile", async (req, res) => {
      const user = await usersCollection.findOne({ email: req.query.email });
      const registration = await campsJoinCollection.findOne({
        email: req.query.email,
      });

      res.send({
        name: user?.name,
        photoURL: user?.photoURL,
        contact: registration?.emergencyContact || "",
      });
    });

    app.patch("/update-profile", verifyJWT, async (req, res) => {
      const { email, name, photoURL, contact } = req.body;
      await usersCollection.updateOne({ email }, { $set: { name, photoURL } });
      await campsJoinCollection.updateMany(
        { email },
        { $set: { emergencyContact: contact } }
      );
      res.send({ success: true });
    });

    // console.log("Pinged your deployment. Successfully connected to MongoDB!");
  } catch (error) {
    console.error("Database connection error:", error);
  }
}

run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("MediCamp Server is Running");
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

// use middleware

// const express = require("express");
// const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
// require("dotenv").config();
// const cors = require("cors");
// const jwt = require("jsonwebtoken");
// const stripe = require("stripe")(process.env.PAYMENT_SECRET_KEY);
// const app = express();

// const port = process.env.PORT || 3000;

// app.use(cors());
// app.use(express.json());

// const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.fnfwwoo.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0`;

// const client = new MongoClient(uri, {
//   serverApi: {
//     version: ServerApiVersion.v1,
//     strict: true,
//     deprecationErrors: true,
//   },
// });

// async function run() {
//   try {
//     await client.connect();
//     console.log("Connected to MongoDB");

//     const db = client.db("campDB");
//     const campsCollection = db.collection("camps");
//     const campsJoinCollection = db.collection("campsJoin");
//     const usersCollection = db.collection("users");
//     const feedbacksCollection = db.collection("feedback");
//     const SECRET_KEY = process.env.JWT_SECRET;

//     // jwt token api

//     app.post("/jwt", async (req, res) => {
//       const { email } = req.body;
//       const user = { email };
//       const token = jwt.sign(user, SECRET_KEY, { expiresIn: "1h" });
//       res.send({ token });
//     });

//     // JWT Verify Middleware
//     const verifyJWT = (req, res, next) => {
//       const token = req.headers.authorization?.split(" ")[1];
//       if (!token) return res.status(401).send("unauthorized");

//       jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
//         if (err) return res.status(403).send("forbidden");
//         req.decoded = decoded; // এটা হওয়া উচিত req.user না হয়ে
//         next();
//       });
//     };

//     const verifyOrganizer = async (req, res, next) => {
//       const email = req.user.email;
//       const query = { email };
//       const user = await usersCollection.findOne(query);
//       if (!user || user.role !== "organizer") {
//         return res.status(403).send({ message: "forbidden access" });
//       }
//       next();
//     };

//     // Step 1: Clean up existing duplicate data
//     async function cleanupDuplicates() {
//       try {
//         const duplicates = await campsJoinCollection
//           .aggregate([
//             {
//               $group: {
//                 _id: { email: "$email", campId: "$campId" },
//                 ids: { $push: "$_id" },
//                 count: { $sum: 1 },
//               },
//             },
//             {
//               $match: {
//                 count: { $gt: 1 },
//               },
//             },
//           ])
//           .toArray();

//         if (duplicates.length > 0) {
//           console.log(
//             `Found ${duplicates.length} duplicate entries. Cleaning up...`
//           );

//           for (const duplicate of duplicates) {
//             // Keep the first document and delete others
//             const idsToDelete = duplicate.ids.slice(1);
//             await campsJoinCollection.deleteMany({
//               _id: { $in: idsToDelete.map((id) => new ObjectId(id)) },
//             });

//             // Update participant count in camps collection
//             const campId = duplicate._id.campId;
//             const correctCount = await campsJoinCollection.countDocuments({
//               campId,
//             });
//             await campsCollection.updateOne(
//               { _id: new ObjectId(campId) },
//               { $set: { participants: correctCount } }
//             );
//           }
//           console.log("Duplicate cleanup completed");
//         }
//       } catch (error) {
//         console.error("Error during duplicate cleanup:", error);
//       }
//     }

//     // Step 2: Create unique index after cleanup
//     async function ensureIndexes() {
//       try {
//         await campsJoinCollection.createIndex(
//           { email: 1, campId: 1 },
//           { unique: true }
//         );
//         console.log("Unique index created successfully");
//       } catch (error) {
//         console.error(
//           "Index creation failed. There might still be duplicates:",
//           error
//         );
//         await cleanupDuplicates();
//         await campsJoinCollection.createIndex(
//           { email: 1, campId: 1 },
//           { unique: true }
//         );
//       }
//     }

//     // Run cleanup and index creation on startup
//     await cleanupDuplicates();
//     await ensureIndexes();

//     // Users API
//     app.post("/users", async (req, res) => {
//       const userInfo = req.body;
//       const existing = await usersCollection.findOne({ email: userInfo.email });
//       if (existing) return res.send({ message: "User already exists" });

//       const result = await usersCollection.insertOne(userInfo);
//       res.send(result);
//     });

//     app.get("/users/role/:email", async (req, res) => {
//       const email = req.params.email;
//       const user = await usersCollection.findOne({ email });
//       res.send({ role: user?.role || "user" });
//     });

//     // Camps API
//     app.post("/camps", verifyJWT, verifyOrganizer, async (req, res) => {
//       const campData = { ...req.body, participants: 0 };
//       const result = await campsCollection.insertOne(campData);
//       res.send(result);
//     });

//     app.get("/camps", async (req, res) => {
//       const result = await campsCollection
//         .find()
//         .sort({ participants: -1 })
//         .limit(6)
//         .toArray();
//       res.send(result);
//     });

//     app.get("/available-camps", async (req, res) => {
//       const { search, sort } = req.query;
//       let query = {};
//       let sortOption = {};

//       if (search) {
//         query = {
//           $or: [
//             { campName: { $regex: search, $options: "i" } },
//             { location: { $regex: search, $options: "i" } },
//             { doctorName: { $regex: search, $options: "i" } },
//           ],
//         };
//       }

//       if (sort === "most-registered") {
//         sortOption = { participants: -1 };
//       } else if (sort === "lowest-fee") {
//         sortOption = { fees: 1 };
//       } else if (sort === "highest-fee") {
//         sortOption = { fees: -1 };
//       } else {
//         sortOption = { campName: 1 }; // Default alphabetical
//       }

//       const result = await campsCollection
//         .find(query)
//         .sort(sortOption)
//         .toArray();
//       res.send(result);
//     });

//     app.get("/available-camps/:id", async (req, res) => {
//       const result = await campsCollection.findOne({
//         _id: new ObjectId(req.params.id),
//       });
//       res.send(result);
//     });

//     // Camp Registration API
//     app.post("/camps-join", async (req, res) => {
//       const data = req.body;
//       const { email, campId } = data;
//       const session = client.startSession();

//       try {
//         await session.withTransaction(async () => {
//           // Check for existing registration
//           const existing = await campsJoinCollection.findOne(
//             { email, campId },
//             { session }
//           );

//           if (existing) {
//             throw new Error("You have already registered for this camp");
//           }

//           // Insert new registration
//           const registrationData = {
//             ...data,
//             status: "unpaid",
//             confirmationStatus: "Pending",
//             registeredAt: new Date(),
//           };

//           const result = await campsJoinCollection.insertOne(registrationData, {
//             session,
//           });

//           // Update participant count with validation
//           const updateResult = await campsCollection.updateOne(
//             { _id: new ObjectId(campId) },
//             { $inc: { participants: 1 } },
//             { session }
//           );

//           if (updateResult.matchedCount === 0) {
//             throw new Error("Camp not found for participant count update");
//           }

//           res.send({
//             success: true,
//             insertedId: result.insertedId,
//             message: "Registration successful",
//           });
//         });
//       } catch (error) {
//         if (error.message.includes("duplicate key")) {
//           res.status(400).send({
//             success: false,
//             message: "You have already registered for this camp",
//           });
//         } else {
//           console.error("Registration error:", error);
//           res.status(500).send({
//             success: false,
//             message: error.message || "Registration failed",
//           });
//         }
//       } finally {
//         await session.endSession();
//       }
//     });

//     // Check join status endpoint
//     app.get("/check-join-status", async (req, res) => {
//       const { email, campId } = req.query;
//       if (!email || !campId) {
//         return res.status(400).send({ error: "Email and campId are required" });
//       }

//       try {
//         const existing = await campsJoinCollection.findOne({ email, campId });
//         res.send({ joined: !!existing });
//       } catch (error) {
//         console.error("Error checking join status:", error);
//         res.status(500).send({ error: "Failed to check join status" });
//       }
//     });

//     // Organizer Dashboard API
//     app.get(
//       "/organizer-camps",
//       verifyJWT,
//       verifyOrganizer,
//       async (req, res) => {
//         const result = await campsCollection
//           .find({ organizerEmail: req.query.email })
//           .toArray();
//         res.send(result);
//       }
//     );

//     app.delete(
//       "/delete-camp/:id",
//       verifyJWT,
//       verifyOrganizer,
//       async (req, res) => {
//         const result = await campsCollection.deleteOne({
//           _id: new ObjectId(req.params.id),
//         });
//         res.send(result);
//       }
//     );

//     app.patch(
//       "/update-camp/:id",
//       verifyJWT,
//       verifyOrganizer,
//       async (req, res) => {
//         const { _id, ...updateData } = req.body;
//         const result = await campsCollection.updateOne(
//           { _id: new ObjectId(req.params.id) },
//           { $set: updateData }
//         );
//         res.send(result);
//       }
//     );

//     app.get(
//       "/registered-camps",
//       verifyJWT,
//       verifyOrganizer,
//       async (req, res) => {
//         const result = await campsJoinCollection
//           .find({ organizerEmail: req.query.email })
//           .toArray();
//         res.send(result);
//       }
//     );

//     // Participant Dashboard API
//     app.get("/participant-analytics", verifyJWT, async (req, res) => {
//       const result = await campsJoinCollection
//         .find({ email: req.query.email })
//         .toArray();
//       res.send(result);
//     });

//     app.get("/user-registered-camps", verifyJWT, async (req, res) => {
//       const result = await campsJoinCollection
//         .find({ email: req.query.email })
//         .toArray();
//       res.send(result);
//     });

//     // Payment API
//     app.post("/create-payment-intent", async (req, res) => {
//       const { amount } = req.body;
//       const paymentIntent = await stripe.paymentIntents.create({
//         amount: Math.round(amount * 100), // Convert to cents
//         currency: "usd",
//       });
//       res.send({ clientSecret: paymentIntent.client_secret });
//     });

//     app.patch("/update-payment-status/:id", async (req, res) => {
//       const { status, transactionId } = req.body;
//       const result = await campsJoinCollection.updateOne(
//         { _id: new ObjectId(req.params.id) },
//         { $set: { status, transactionId } }
//       );
//       res.send(result);
//     });

//     app.delete("/cancel-registration/:id", verifyJWT, async (req, res) => {
//       const registration = await campsJoinCollection.findOne({
//         _id: new ObjectId(req.params.id),
//       });

//       if (!registration) {
//         return res.status(404).send({ message: "Registration not found" });
//       }

//       if (registration.status === "paid") {
//         return res
//           .status(400)
//           .send({ message: "Cannot cancel paid registration" });
//       }

//       const session = client.startSession();
//       try {
//         await session.withTransaction(async () => {
//           // Delete registration
//           await campsJoinCollection.deleteOne(
//             { _id: new ObjectId(req.params.id) },
//             { session }
//           );

//           // Decrement participant count
//           await campsCollection.updateOne(
//             { _id: new ObjectId(registration.campId) },
//             { $inc: { participants: -1 } },
//             { session }
//           );
//         });
//         res.send({ success: true });
//       } finally {
//         await session.endSession();
//       }
//     });

//     // Feedback API
//     app.post("/submit-feedback", async (req, res) => {
//       const feedback = {
//         ...req.body,
//         submittedAt: new Date(),
//       };
//       const result = await feedbacksCollection.insertOne(feedback);
//       res.send(result);
//     });

//     app.get("/feedbacks", async (req, res) => {
//       const result = await feedbacksCollection.find().toArray();
//       res.send(result);
//     });

//     // Profile API
//     app.get("/participant-profile", async (req, res) => {
//       const user = await usersCollection.findOne({ email: req.query.email });
//       const registration = await campsJoinCollection.findOne({
//         email: req.query.email,
//       });

//       res.send({
//         name: user?.name,
//         photoURL: user?.photoURL,
//         contact: registration?.emergencyContact || "",
//       });
//     });

//     app.patch("/update-profile", verifyJWT, async (req, res) => {
//       const { email, name, photoURL, contact } = req.body;
//       await usersCollection.updateOne({ email }, { $set: { name, photoURL } });
//       await campsJoinCollection.updateMany(
//         { email },
//         { $set: { emergencyContact: contact } }
//       );
//       res.send({ success: true });
//     });

//     console.log("Pinged your deployment. Successfully connected to MongoDB!");
//   } catch (error) {
//     console.error("Database connection error:", error);
//   }
// }

// run().catch(console.dir);

// app.get("/", (req, res) => {
//   res.send("MediCamp Server is Running");
// });

// app.listen(port, () => {
//   console.log(`Server running on port ${port}`);
// });
