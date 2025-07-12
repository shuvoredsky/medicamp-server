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
    const campsCollection = client.db("campDB").collection("camps");
    const campsJoinCollection = client.db("campDB").collection("campsJoin");
    const usersCollection = client.db("campDB").collection("users");
    await client.connect();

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
          res.send({ role: user.role || "user" }); // Default fallback
        } else {
          res.status(404).send({ message: "User not found" });
        }
      } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Server error" });
      }
    });

    // Backend route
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
      if (!email) return res.status(400).send({ error: "Email required" });

      const result = await campsJoinCollection.findOne({ email: email });
      if (!result) {
        return res.status(404).send({ message: "Participant not found" });
      }
      res.send(result);
    });

    app.patch("/update-participant/:id", async (req, res) => {
      const id = req.params.id;
      const updatedData = req.body;
      const result = await campsJoinCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updatedData }
      );
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: "Participant not found" });
      }
      res.send(result);
    });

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

    // stripe setup

    app.post("/create-payment-intent", async (req, res) => {
      const { amount } = req.body; // e.g. 2500 for $25.00
      try {
        const paymentIntent = await stripe.paymentIntents.create({
          amount,
          currency: "usd",
          payment_method_types: ["card"],
        });
        res.send({ clientSecret: paymentIntent.client_secret });
      } catch (error) {
        res.status(500).send({ error: error.message });
      }
    });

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

    // const { ObjectId } = require("mongodb");

    app.patch("/update-camp/:campId", async (req, res) => {
      const id = req.params.campId;
      const { _id, ...updatedData } = req.body; // exclude _id

      const result = await campsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updatedData }
      );

      res.send(result);
    });

    // Route for fetching registered participants for a specific organizer
    app.get("/registered-camps", async (req, res) => {
      const email = req.query.email;
      if (!email) return res.status(400).send({ error: "Email required" });

      // Find registrations where organizerEmail matches
      const query = { organizerEmail: email };
      const result = await campsJoinCollection.find(query).toArray();

      if (!result.length) {
        return res.status(404).send({ message: "No registered camps found" });
      }

      res.send(result);
    });

    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Where is it server is running!");
});

app.listen(port, () => {
  console.log(`Where is It server is running at ${port}`);
});
