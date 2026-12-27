import { expect } from "chai"
import { type Address, parseEther, zeroHash } from "viem"
import { ItemType, OrderType, Side } from "../src/constants"
import { SeaportError } from "../src/errors"
import type { CreateOrderAction, OrderWithCounter } from "../src/types"
import { getMaximumSizeForOrder } from "../src/utils/item"
import { describeWithFixture } from "./utils/setup"

// Seaport moves exactly one token per ERC721 transfer, so a fill that would
// move more than one NFT from a single ERC721 item reverts. The SDK used to let
// such a fill reach its balance checks, which then reported that the fulfiller
// lacked NFTs. It now names the problem, checked against the amounts the fill
// actually moves, so finishing the last NFT of a partly filled order still works.
describeWithFixture(
  "As a user I want a clear error when a fill would move several NFTs from one ERC721 item",
  fixture => {
    let offerer: Address
    let zone: Address
    let fulfiller: Address

    beforeEach(async () => {
      const { accounts, testErc20, testErc721 } = fixture
      ;[offerer, zone, fulfiller] = accounts
      await testErc20.write.mint([offerer, parseEther("100")])
      await testErc721.write.mint([fulfiller, 1n])
      await testErc721.write.mint([fulfiller, 2n])
    })

    const criteriaFor = (identifier: bigint) => [{ identifier, proof: [] }]

    const sdkError = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error, "expected a SeaportError").to.be.instanceOf(SeaportError)
      return error as SeaportError
    }

    const fill = async (
      order: OrderWithCounter,
      unitsToFill?: bigint,
      identifier = 1n,
    ) => {
      const { executeAllActions } = await fixture.seaport.fulfillOrder({
        order,
        unitsToFill,
        considerationCriteria: criteriaFor(identifier),
        account: fulfiller,
      })
      const receipt = await fixture.publicClient.waitForTransactionReceipt({
        hash: await executeAllActions(),
      })
      expect(receipt.status).to.eq("success")
    }

    // 2 NFTs for 10 ERC20 with a 2.5% fee: the amounts split into 2 units of
    // one NFT each.
    const twoNftOffer = async () =>
      (
        await fixture.seaport.createOrder({
          startTime: 0n,
          allowPartialFills: true,
          offer: [
            { amount: parseEther("10"), token: fixture.testErc20.address },
          ],
          consideration: [
            {
              itemType: ItemType.ERC721,
              token: fixture.testErc721.address,
              identifiers: [],
              amount: 2n,
              recipient: offerer,
            },
          ],
          fees: [{ recipient: zone, basisPoints: 250 }],
        })
      ).executeAllActions()

    // An order for several NFTs for 10 ERC20 with a 2.5% fee, of a shape
    // createOrder refuses to sign. Built as a single-NFT offer, then signed with
    // signOrder (which takes raw components) asking for `amount`: the order an
    // older seaport-js would have returned.
    const legacyOffer = async (
      amount: bigint,
      orderType: OrderType,
    ): Promise<OrderWithCounter> => {
      const { seaport, testErc20, testErc721 } = fixture
      const { actions, executeApprovals } = await seaport.createOrder({
        startTime: 0n,
        offer: [{ amount: parseEther("10"), token: testErc20.address }],
        consideration: [
          {
            itemType: ItemType.ERC721,
            token: testErc721.address,
            identifiers: [],
            recipient: offerer,
          },
        ],
        fees: [{ recipient: zone, basisPoints: 250 }],
      })
      await executeApprovals()
      const { orderComponents } = actions[
        actions.length - 1
      ] as CreateOrderAction
      const [nft, ...fees] = orderComponents.consideration
      const parameters = {
        ...orderComponents,
        orderType,
        consideration: [
          { ...nft, startAmount: amount, endAmount: amount },
          ...fees,
        ],
      }
      return { parameters, signature: await seaport.signOrder(parameters) }
    }

    // 3 NFTs that allow partial fills, but whose amounts only split into 1 unit.
    const legacyThreeNftOffer = () => legacyOffer(3n, OrderType.PARTIAL_OPEN)

    describe("fulfillOrder", () => {
      it("asks for one unit per NFT instead of reporting a missing balance", async () => {
        const { seaport } = fixture
        const order = await twoNftOffer()
        expect(getMaximumSizeForOrder(order)).to.eq(2n)

        const error = await sdkError(
          seaport.fulfillOrder({
            order,
            considerationCriteria: criteriaFor(1n),
            account: fulfiller,
          }),
        )
        expect(error.code).to.eq("INVALID_UNITS")
        expect(error.message).to.include("Cannot fill 2 NFTs")
        expect(error.message).to.include("pass `unitsToFill: 1n`")
      })

      it("fills one NFT when asked for one unit", async () => {
        const { testErc721 } = fixture
        const order = await twoNftOffer()

        await fill(order, 1n)

        expect(await testErc721.read.ownerOf([1n])).to.eq(offerer)
        expect(await testErc721.read.ownerOf([2n])).to.eq(fulfiller)
      })

      it("fills the last NFT of a half-filled order without unitsToFill", async () => {
        const { seaport, testErc721 } = fixture
        const order = await twoNftOffer()
        await fill(order, 1n, 1n)

        // What is left is one unit, one NFT, so the default fill moves one.
        await fill(order, undefined, 2n)

        expect(await testErc721.read.ownerOf([1n])).to.eq(offerer)
        expect(await testErc721.read.ownerOf([2n])).to.eq(offerer)
        const { totalFilled, totalSize } = await seaport.getOrderStatus(
          seaport.getOrderHash(order.parameters),
        )
        expect(totalFilled).to.eq(totalSize)
      })

      it("says an order whose amounts do not split per NFT cannot be filled, before any balance check", async () => {
        const { seaport } = fixture
        const order = await legacyThreeNftOffer()
        expect(getMaximumSizeForOrder(order)).to.eq(1n)

        // The fulfiller holds 2 of the 3 NFTs, so a balance check would have
        // thrown FULFILLER_INSUFFICIENT_BALANCE first.
        for (const unitsToFill of [undefined, 1n]) {
          const error = await sdkError(
            seaport.fulfillOrder({
              order,
              unitsToFill,
              considerationCriteria: criteriaFor(1n),
              account: fulfiller,
            }),
          )
          expect(error.code).to.eq("INVALID_UNITS")
          expect(error.message).to.include(
            "cannot be filled through fulfillOrder or fulfillOrders",
          )
          expect(error.message).to.include("asks for 3 NFTs")
          expect(error.message).to.include("only divide into 1 unit(s)")
        }
      })

      it("says a FULL order for several NFTs cannot be filled, even when its amounts split per NFT", async () => {
        const { seaport } = fixture
        // 2 NFTs for 10 ERC20 with a 2.5% fee splits into 2 units, but a FULL
        // order only takes a whole fill, which moves both NFTs in one transfer.
        const order = await legacyOffer(2n, OrderType.FULL_OPEN)
        expect(getMaximumSizeForOrder(order)).to.eq(2n)

        const errors = [
          await sdkError(
            seaport.fulfillOrder({
              order,
              considerationCriteria: criteriaFor(1n),
              account: fulfiller,
            }),
          ),
          await sdkError(
            seaport.fulfillOrders({
              fulfillOrderDetails: [
                { order, considerationCriteria: criteriaFor(1n) },
              ],
              account: fulfiller,
            }),
          ),
        ]
        for (const error of errors) {
          expect(error.code).to.eq("INVALID_UNITS")
          expect(error.message).to.include(
            "cannot be filled through fulfillOrder or fulfillOrders",
          )
          expect(error.message).to.include(
            "does not allow partial fills, so it can only be filled whole",
          )
          expect(error.message).to.not.include("unitsToFill: 1n")
        }
      })

      it("matches what Seaport does with that order", async () => {
        const { seaportContract } = fixture
        const order = await legacyThreeNftOffer()

        // The whole order is the only fill its amounts allow, and it moves all
        // 3 NFTs in one transfer.
        await expect(
          seaportContract.simulate.fulfillAdvancedOrder(
            [
              { ...order, numerator: 1n, denominator: 1n, extraData: "0x" },
              [
                {
                  orderIndex: 0n,
                  side: Side.CONSIDERATION,
                  index: 0n,
                  identifier: 1n,
                  criteriaProof: [],
                },
              ],
              zeroHash,
              fulfiller,
            ],
            { account: fulfiller },
          ),
        ).to.be.revertedWithCustomError("InvalidERC721TransferAmount")
      })
    })

    describe("fulfillOrders", () => {
      it("gives the same errors for each order it would fill", async () => {
        const { seaport } = fixture

        const perNft = await sdkError(
          seaport.fulfillOrders({
            fulfillOrderDetails: [
              {
                order: await twoNftOffer(),
                considerationCriteria: criteriaFor(1n),
              },
            ],
            account: fulfiller,
          }),
        )
        expect(perNft.code).to.eq("INVALID_UNITS")
        expect(perNft.message).to.include("pass `unitsToFill: 1n`")

        const unfillable = await sdkError(
          seaport.fulfillOrders({
            fulfillOrderDetails: [
              {
                order: await legacyThreeNftOffer(),
                considerationCriteria: criteriaFor(1n),
              },
            ],
            account: fulfiller,
          }),
        )
        expect(unfillable.code).to.eq("INVALID_UNITS")
        expect(unfillable.message).to.include(
          "cannot be filled through fulfillOrder or fulfillOrders",
        )
      })
    })
  },
)
