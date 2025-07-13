const express = require("express");
require("dotenv").config();
const cors = require("cors");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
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

// Define participantCollection globally
let participantCollection;

const verifyFireBaseToken = async (req, res, next) => {
  const authHeader = req.headers?.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).send({ message: "unauthorized access" });
  }
  const token = authHeader.split(" ")[1];

  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.decoded = decoded;
    next();
  } catch (error) {
    return res.status(401).send({ message: "unauthorized access" });
  }
};

async function run() {
  try {
    // Connect to MongoDB
    await client.connect();
    console.log("Connected to MongoDB");

    // Define all collections
    const campsCollection = client.db("campDB").collection("camps");
    const campsJoinCollection = client.db("campDB").collection("campsJoin");
    const usersCollection = client.db("campDB").collection("users");
    const feedbacksCollection = client.db("campDB").collection("feedback");
    const participantCollection = client
      .db("campDB")
      .collection("participants"); // Define globally

    // Test the connection
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );

    // Users
    app.post("/users", async (req, res) => {
      const userInfo = req.body;
      const existing = await usersCollection.findOne({ email: userInfo.email });
      if (existing) {
        return res.send({ message: "User already exists" });
      }
      const result = await usersCollection.insertOne(userInfo);
      res.send(result);
    });

    app.get("/users/role/:email", async (req, res) => {
      const email = req.params.email;
      try {
        const user = await usersCollection.findOne({ email });
        if (user) {
          res.send({ role: user.role || "user" });
        } else {
          res.status(404).send({ message: "User not found" });
        }
      } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Server error" });
      }
    });

    // Participant Analytics
    app.get("/participant-analytics", async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.status(400).send({ error: "Email is required" });
      }
      const result = await campsJoinCollection.find({ email }).toArray();
      res.send(result);
    });

    app.get("/participant-profile", async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.status(400).send({ error: "Email is required" });
      }

      // Fetch user data from usersCollection
      const user = await usersCollection.findOne({ email });
      if (!user) {
        return res.status(404).send({ error: "User not found" });
      }

      // Fetch emergencyContact from campsJoinCollection (if exists)
      const campJoinData = await campsJoinCollection.findOne({ email });
      const contact = campJoinData?.emergencyContact || "";

      // Prepare profile data
      const profileData = {
        name: user.name || "",
        photoURL: user.photoURL || "",
        contact: contact,
      };

      res.send(profileData);
    });

    // Update Profile Endpoint
    app.patch("/update-profile", async (req, res) => {
      const { email, name, photoURL, contact } = req.body;
      if (!email || !name || !photoURL || !contact) {
        return res.status(400).send({
          error: "All fields (email, name, photoURL, contact) are required",
        });
      }

      // Update usersCollection
      const userUpdateResult = await usersCollection.updateOne(
        { email: email },
        { $set: { name, photoURL } }
      );
      if (userUpdateResult.matchedCount === 0) {
        return res.status(404).send({ message: "User not found" });
      }

      // Update campsJoinCollection with emergencyContact
      const campJoinUpdateResult = await campsJoinCollection.updateOne(
        { email: email },
        { $set: { emergencyContact: contact } },
        { upsert: true }
      );

      res.send({
        message: "Profile updated successfully",
        userUpdateResult,
        campJoinUpdateResult,
      });
    });

    // Payment History Endpoint
    app.get("/payment-history", async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.status(400).send({ error: "Email is required" });
      }

      // Fetch payment history from campsJoinCollection based on email
      const paymentHistory = await campsJoinCollection
        .find({ email: email })
        .toArray();

      if (!paymentHistory.length) {
        return res.status(404).send({ message: "No payment history found" });
      }

      // Filter relevant fields
      const formattedHistory = paymentHistory.map((item) => ({
        campName: item.campName,
        fees: item.fees,
        paymentStatus: item.status,
        confirmationStatus: item.confirmationStatus,
      }));

      res.send(formattedHistory);
    });

    // User Registered Camps
    app.get("/user-registered-camps", async (req, res) => {
      const email = req.query.email;
      if (!email) {
        return res.status(400).send({ error: "Email required" });
      }
      const result = await campsJoinCollection.find({ email: email }).toArray();
      res.send(result);
    });

    // Create Payment Intent
    app.post("/create-payment-intent", async (req, res) => {
      const { amount } = req.body;
      if (!amount || amount <= 0) {
        return res.status(400).send({ error: "Valid amount required" });
      }
      try {
        const paymentIntent = await stripe.paymentIntents.create({
          amount: amount,
          currency: "usd",
          automatic_payment_methods: { enabled: true },
        });
        res.send({ clientSecret: paymentIntent.client_secret });
      } catch (error) {
        res.status(500).send({
          error: "Payment intent creation failed",
          details: error.message,
        });
      }
    });

    // Update Payment Status
    app.patch("/update-payment-status/:id", async (req, res) => {
      const id = req.params.id;
      const { status, transactionId, confirmationStatus } = req.body;
      if (!status || !transactionId || !confirmationStatus) {
        return res.status(400).send({ error: "Missing required fields" });
      }
      const result = await campsJoinCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status, transactionId, confirmationStatus } }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "Camp registration not found" });
      }
      res.send(result);
    });

    // Cancel Registration
    app.delete("/cancel-registration/:id", async (req, res) => {
      const id = req.params.id;
      const result = await campsJoinCollection.deleteOne({
        _id: new ObjectId(id),
      });
      if (result.deletedCount === 0) {
        return res.status(404).send({ message: "Camp registration not found" });
      }
      res.send(result);
    });

    // Submit Feedback
    app.post("/submit-feedback", async (req, res) => {
      const { campId, participantEmail, rating, comment } = req.body;
      if (!campId || !participantEmail || !rating || !comment) {
        return res.status(400).send({ error: "All fields are required" });
      }
      const feedback = {
        campId: new ObjectId(campId),
        participantEmail,
        rating: parseInt(rating),
        comment,
        submittedAt: new Date(),
      };
      const result = await feedbacksCollection.insertOne(feedback);
      res.send(result);
    });

    app.get("/submit-feedback", async (req, res) => {
      const data = req.query; // Use req.query for GET requests
      const result = await feedbacksCollection.find(data).toArray();
      res.send(result);
    });

    // Camps
    app.post("/camps", async (req, res) => {
      try {
        const campData = req.body;
        const result = await campsCollection.insertOne(campData);
        res.send(result);
      } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Failed to insert camp" });
      }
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
      const result = await campsCollection.find().toArray();
      res.send(result);
    });

    app.get("/available-camps/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await campsCollection.findOne(query);
      res.send(result);
    });

    //
    // ... (keeping only the first /create-payment-intent)

    // Camps Join
    app.post("/camps-join", async (req, res) => {
      const data = req.body;
      const result = await campsJoinCollection.insertOne(data);
      res.send(result);
    });

    app.patch("/camps-update-count/:id", async (req, res) => {
      const id = req.params.id;
      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $inc: { participants: 1 },
      };
      const result = await campsCollection.updateOne(filter, updateDoc);
      res.send(result);
    });

    app.get("/organizer-camps", async (req, res) => {
      const email = req.query.email;
      const query = { organizerEmail: email };
      const result = await campsCollection.find(query).toArray();
      res.send(result);
    });

    app.delete("/delete-camp/:campId", async (req, res) => {
      const id = req.params.campId;
      const result = await campsCollection.deleteOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    app.patch("/update-camp/:campId", async (req, res) => {
      const id = req.params.campId;
      const { _id, ...updatedData } = req.body;
      const result = await campsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updatedData }
      );
      res.send(result);
    });

    app.get("/registered-camps", async (req, res) => {
      const email = req.query.email;
      if (!email) return res.status(400).send({ error: "Email required" });
      const query = { organizerEmail: email };
      const result = await campsJoinCollection.find(query).toArray();
      if (!result.length) {
        return res.status(404).send({ message: "No registered camps found" });
      }
      res.send(result);
    });
  } catch (error) {
    console.error("Run error:", error);
  }
}

run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Where is it server is running!");
});

app.listen(port, () => {
  console.log(`Where is It server is running at ${port}`);
});
