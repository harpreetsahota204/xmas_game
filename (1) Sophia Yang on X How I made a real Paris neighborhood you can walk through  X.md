## Article

[

](https://x.com/sophiamyang/article/2129987416799002816)

See new posts

## Conversation

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/OvXJpS9__x96.jpg)

](https://x.com/sophiamyang)

[

Sophia Yang



](https://x.com/sophiamyang)

[

@sophiamyang

](https://x.com/sophiamyang)

Subscribe

Click to Subscribe to sophiamyang

[

![Image]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HY8tOsdWwAA0m0c.jpeg)





](https://x.com/sophiamyang/article/2129987416799002816/media/2129970879245238272)

How I made a real Paris neighborhood you can walk through

4

4

27

[

3K



](https://x.com/sophiamyang/status/2129987416799002816/analytics)

I recreated the Paris neighborhood I used to live in with

[@FireworksAI\_HQ](https://x.com/FireworksAI_HQ)

Nexus in

[@OpenAI](https://x.com/OpenAI)

Codex, purely in

[@threejs](https://x.com/threejs)

Real streets, real shops: 100+ you can walk into, right in your browser:

[https://sophiamyang.github.io/le-canal-de-memoire/](https://sophiamyang.github.io/le-canal-de-memoire/)

.

0:03 / 0:30

## 

Where the street and the shops came from

The street: OpenStreetMap, Paris open data and IGN's laser scan

-   Where things are: the canal, streets, sidewalks, building footprints and trees, from OpenStreetMap and Paris's open data.
    
-   How tall things are: every roof height, from IGN's LiDAR HD survey, a laser scan of the city flown in March 2023.
    
-   What that gave: a street to stand in, at the right size, but nothing about what the shops look like. That's where Street View came in.
    

[

![Image]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HY8tt0iWIAAeAkB.jpeg)





](https://x.com/sophiamyang/article/2129987416799002816/media/2129971413989597184)

The same few blocks around Antoine & Lili: the map gave the plan, the laser scan gave every height. Map data © OpenStreetMap contributors; heights from IGN LiDAR HD (Licence Ouverte 2.0).

The shops: Google Street View, Google Maps photos, shop websites and press

For every shop on the route, the agents answered three questions, each from its own evidence:

-   Which shop is this? Map listings and the shop's own website, checked against a recent photo.
    
-   What does the front look like, and where do customers go in? Google Street View at that address.
    
-   What does the inside look like? Photos of that exact branch: the shop's own site, press, or customer photos on Google Maps.
    

Details that mattered:

-   Street View was the main reference for every front. Researchers went through it address by address, and reviewers compared each build against the same fixed set of Street View viewpoints along the route, shown next to the game from the same spot and direction
    
-   Every picture has a date, and shops change. At 93 Quai de Valmy, a 2017 Street View image shows Sandro and a 2025 photo shows GAYA, so the game has GAYA.
    
-   An address isn't a door. The pink, green and yellow Antoine & Lili fronts all share 95 Quai de Valmy, so the game has three fronts with three doors.
    

[

![Image]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HY8uEs3WsAAB-E8.jpeg)





](https://x.com/sophiamyang/article/2129987416799002816/media/2129971807067222016)

Left, the real street in October 2026 (Panoramax/IGN, by nassigny, Licence Ouverte 2.0). Right, the game from the same spots.

With the photos as references, every front and room is modeled in 3D. That gave 176 walk-in shops:

-   164 photo-informed or partially photo-informed
    
-   12 inferred, labeled in the game as imagined
    

## 

How the agents split the work

Over 52 agent launches, every piece of the neighborhood went through the same five steps.

[

![Image]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HY88nNiW8AANhBT.jpeg)





](https://x.com/sophiamyang/article/2129987416799002816/media/2129987793115869184)

1.  Researchers. Each took one street, door by door, and handed back dated evidence for every door. Doors with thin evidence went on a hold list, and nothing was built there.
    
2.  Builders each built one thing, like the McDonald's République interior, on a copy of the game. Each brief named the files that builder could edit.
    
3.  The project lead, the main agent that wrote the briefs, merged the pieces and froze one candidate build, usually identified by its file hash.
    
4.  Two checks ran on that exact file. Reviewers, who never touched the code, put renders next to photos of that branch (or Street View at 19 points for the street), zoomed in 2× and 4×, and returned a pass or a ranked list of fixes. Picard's first review, for example, failed it on four things, starting with a fascia too wide and too green. QA scripts walked every changed shop in real Chrome, by keyboard and touch, and ran 12 automated checks, such as every shop being reachable from the sidewalk and the bike never passing through a pedestrian.
    
5.  Only the exact file that passed was released. If anything changed, the checks ran again.
    

## 

Running the agents on Nexus

The agents ran in Codex, connected to Fireworks through

[Nexus](https://docs.fireworks.ai/nexus)

. Nexus Auto picks a model for each turn: easy turns go to an open model on Fireworks, harder ones to a closed model on my own account. Nexus saved me $300+ for this project.

[

![Image]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HY85P94XYAEnNaf.jpeg)





](https://x.com/sophiamyang/article/2129987416799002816/media/2129984095241330689)

## 

Do it on your own street

Here's the order I'd follow again:

1.  Lay out the street from open map data, with heights from an elevation survey if your city has one.
    
2.  Take one block and one shop all the way: model the front, put the door where customers really go in, build the room, and walk from the sidewalk in and back out.
    
3.  Widen block by block. Log every door with dated evidence, and put the ones you can't confirm on hold.
    
4.  Match the look against dated photos as you go. Check that shadows exist and compare color: my first version was twice as saturated as the real street.
    
5.  Keep measuring frame time, and ship only the exact file that passed every check.
    

I've turned this into a skill you can give an AI coding agent:

[recreate-city-view](https://github.com/sophiamyang/le-canal-de-memoire/tree/main/skills/recreate-city-view)

. It covers each step in more detail, including the evidence for each door, the look, the speed and the testing. Happy building!

[12:12 PM · Dec 7, 2026](https://x.com/sophiamyang/status/2129987416799002816)

·

[

3,009

Views](https://x.com/sophiamyang/status/2129987416799002816/analytics)

4

4

27

11

Relevant

[View quotes](https://x.com/sophiamyang/status/2129987416799002816/quotes)

[

![harpreet]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/9wTEVUER_x96.jpg)



](https://x.com/DataScienceHarp)

Post your reply

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/BW7XvUT4_x96.jpg)

](https://x.com/ryancrowe)

[

crowe | fireworks.ai

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/ThNhIFA5_bigger.png)













](https://x.com/ryancrowe)

[

@ryancrowe

](https://x.com/ryancrowe)

·

[Dec 7](https://x.com/ryancrowe/status/2130013114582376832)

elle elle em~

[

65



](https://x.com/ryancrowe/status/2130013114582376832/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/pF_ig_PT_x96.jpg)

](https://x.com/avisoori1)

[

Avinash Sooriyarachchi



](https://x.com/avisoori1)

[

@avisoori1

](https://x.com/avisoori1)

·

[Dec 7](https://x.com/avisoori1/status/2130005450791985523)

Could be a cool demo app for fireworks. Have you looked into how much it would cost to host a few thousand environments?

2

1

[

74



](https://x.com/avisoori1/status/2130005450791985523/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/OvXJpS9__x96.jpg)

](https://x.com/sophiamyang)

[

Sophia Yang



](https://x.com/sophiamyang)

[

@sophiamyang

](https://x.com/sophiamyang)

·

[Dec 7](https://x.com/sophiamyang/status/2130006775021871529)

oh interesting! tell me more about your thousand environments 👀👀

1

[

71



](https://x.com/sophiamyang/status/2130006775021871529/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/cNElUzp6_x96.jpg)

](https://x.com/the_dismal_tide)

[

👾



](https://x.com/the_dismal_tide)

[

@the\_dismal\_tide

](https://x.com/the_dismal_tide)

·

[Dec 7](https://x.com/the_dismal_tide/status/2130068514060775733)

Did you do any or many interventions yourself? I’m tinkering in this space though less focused on one shotting and more interested in the ux of personally modeling large places

1

[

33



](https://x.com/the_dismal_tide/status/2130068514060775733/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/OvXJpS9__x96.jpg)

](https://x.com/sophiamyang)

[

Sophia Yang



](https://x.com/sophiamyang)

[

@sophiamyang

](https://x.com/sophiamyang)

·

[Dec 7](https://x.com/sophiamyang/status/2130070363820200078)

it's mostly AI running in a loop for a while. I had to intervene sometimes

1

[

38



](https://x.com/sophiamyang/status/2130070363820200078/analytics)

[

![Square profile picture]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/Ep6nI7ky_x96.jpg)



](https://x.com/qdrant_engine)

Qdrant 1.20 brings BM25 ranking to full-text indexes. Index the text you already store, tune k and b per query, search code with the new code tokenizer, and combine text with dense vectors in one hybrid query. Start free today.

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/HYeuOt9aEAAkko4.jpeg)



](https://qdrant.tech/lp/full-text-search/?utm_source=Twitter&utm_medium=Paid-Social&utm_campaign=Full-Text-Search&twclid=28xg2lco8tfsji7au7j7amgdbf)

## 

Discover more

Sourced from across X

[

![Square profile picture]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/xPPJuvXm_x96.jpg)



](https://x.com/ExaAILabs)

[

Exa



](https://x.com/ExaAILabs)

[

@ExaAILabs

](https://x.com/ExaAILabs)

·

[6h](https://x.com/ExaAILabs/status/2130699553318089100)

Exa is going beyond the web. We raised $500M at $7B to organize all of the world’s information.

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/pfLusD2SuosZs5xt.jpg)

99

162

853

[

308K



](https://x.com/ExaAILabs/status/2130699553318089100/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/bRo7PB2S_x96.jpg)

](https://x.com/mitchellh)

[

Mitchell Hashimoto

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/gd76A7Dg_bigger.jpg)













](https://x.com/mitchellh)

[

@mitchellh

](https://x.com/mitchellh)

·

[20h](https://x.com/mitchellh/status/2130488162371977525)

This morning, I was moving my car and discovered a flat so I was outside longer than usual. My wife told me my daughter was playing and started silently getting tears in her eyes and my wife said what’s wrong and she quietly said “daddy didn’t kiss me goodbye today.” Whew, right

Show more

91

67

6K

[

228K



](https://x.com/mitchellh/status/2130488162371977525/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/_asPehVc_x96.jpg)

](https://x.com/sidroopdaska)

[

Siddharth Sharma



](https://x.com/sidroopdaska)

[

@sidroopdaska

](https://x.com/sidroopdaska)

·

[6h](https://x.com/sidroopdaska/status/2130709313023095209)

Introducing Familiar-1: a 27B model that matches GPT-Live, without delegation. - Full-duplex speech - On par with GPT-Live-1.1 (GPT-6 Luna, reasoning off) on intelligence and natural conversation, with 25% lower response latency - Reasoning off - Built in 2 months by 3

Show more

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/i_x4gf1AQAblwCRE.jpg)

146

164

1.1K

[

140K



](https://x.com/sidroopdaska/status/2130709313023095209/analytics)

[

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/xf14RxM8_x96.png)

](https://x.com/ClaudeDevs)

[

ClaudeDevs

![]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/XP8gyBaY_bigger.jpg)













](https://x.com/ClaudeDevs)

[

@ClaudeDevs

](https://x.com/ClaudeDevs)

·

[Dec 8](https://x.com/ClaudeDevs/status/2130377920824877172)

Our new blog post covers common agent harness anti-patterns that can limit Claude's performance. We also share a skill to help you find and fix them.

[

![Unhobbling agent harnesses / claude.dev Blog]((1)%20Sophia%20Yang%20on%20X%20How%20I%20made%20a%20real%20Paris%20neighborhood%20you%20can%20walk%20through%20%20X/Fet_whqQ.png)

Unhobbling agent harnesses / claude.dev Blog





](https://t.co/wT8br5yfsr)

[From claude.dev](https://t.co/wT8br5yfsr)

393

1.4K

14K

[

3.2M



](https://x.com/ClaudeDevs/status/2130377920824877172/analytics)