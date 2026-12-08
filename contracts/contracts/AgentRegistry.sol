// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title AgentRegistry
/// @notice Source of truth for agent identity, creator ownership, metadata references, strategy
///         versions and publication status. Strategy configs live off-chain; each version stores
///         the hash of its canonical JSON so renters can verify exactly what they rented.
contract AgentRegistry is AccessControl {
    bytes32 public constant REVIEWER_ROLE = keccak256("REVIEWER_ROLE");

    enum Status {
        None,
        Pending,
        Active,
        Disabled,
        Rejected
    }

    struct Agent {
        address creator;
        address payout;
        string metadataURI;
        uint32 latestVersion;
        Status status;
        bool rentalsEnabled;
    }

    struct Version {
        bytes32 configHash;
        string uri;
        uint64 createdAt;
    }

    uint256 public nextAgentId = 1;
    mapping(uint256 => Agent) private _agents;
    mapping(uint256 => mapping(uint32 => Version)) private _versions;

    event AgentRegistered(uint256 indexed agentId, address indexed creator, address payout, string metadataURI);
    event VersionPublished(uint256 indexed agentId, uint32 indexed version, bytes32 configHash, string uri);
    event StatusChanged(uint256 indexed agentId, Status status);
    event RentalsToggled(uint256 indexed agentId, bool enabled);
    event PayoutChanged(uint256 indexed agentId, address payout);
    event MetadataChanged(uint256 indexed agentId, string metadataURI);

    error NotCreator();
    error UnknownAgent();
    error ZeroAddress();
    error EmptyHash();

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REVIEWER_ROLE, admin);
    }

    modifier onlyCreator(uint256 agentId) {
        if (_agents[agentId].creator == address(0)) revert UnknownAgent();
        if (_agents[agentId].creator != msg.sender) revert NotCreator();
        _;
    }

    function registerAgent(address payout, string calldata metadataURI, bytes32 configHash, string calldata versionURI)
        external
        returns (uint256 agentId)
    {
        if (payout == address(0)) revert ZeroAddress();
        if (configHash == bytes32(0)) revert EmptyHash();
        agentId = nextAgentId++;
        _agents[agentId] = Agent({
            creator: msg.sender,
            payout: payout,
            metadataURI: metadataURI,
            latestVersion: 1,
            status: Status.Pending,
            rentalsEnabled: true
        });
        _versions[agentId][1] = Version({configHash: configHash, uri: versionURI, createdAt: uint64(block.timestamp)});
        emit AgentRegistered(agentId, msg.sender, payout, metadataURI);
        emit VersionPublished(agentId, 1, configHash, versionURI);
    }

    /// @notice New versions never alter existing rentals: the marketplace pins the version at rental time.
    function publishVersion(uint256 agentId, bytes32 configHash, string calldata uri) external onlyCreator(agentId) returns (uint32 newVersion) {
        if (configHash == bytes32(0)) revert EmptyHash();
        newVersion = ++_agents[agentId].latestVersion;
        _versions[agentId][newVersion] = Version({configHash: configHash, uri: uri, createdAt: uint64(block.timestamp)});
        emit VersionPublished(agentId, newVersion, configHash, uri);
    }

    function setRentalsEnabled(uint256 agentId, bool enabled) external onlyCreator(agentId) {
        _agents[agentId].rentalsEnabled = enabled;
        emit RentalsToggled(agentId, enabled);
    }

    function setPayout(uint256 agentId, address payout) external onlyCreator(agentId) {
        if (payout == address(0)) revert ZeroAddress();
        _agents[agentId].payout = payout;
        emit PayoutChanged(agentId, payout);
    }

    function setMetadata(uint256 agentId, string calldata metadataURI) external onlyCreator(agentId) {
        _agents[agentId].metadataURI = metadataURI;
        emit MetadataChanged(agentId, metadataURI);
    }

    /// @notice Listing review: reviewers approve, disable or reject agents.
    function setStatus(uint256 agentId, Status status) external onlyRole(REVIEWER_ROLE) {
        if (_agents[agentId].creator == address(0)) revert UnknownAgent();
        _agents[agentId].status = status;
        emit StatusChanged(agentId, status);
    }

    function agent(uint256 agentId) external view returns (Agent memory) {
        if (_agents[agentId].creator == address(0)) revert UnknownAgent();
        return _agents[agentId];
    }

    function version(uint256 agentId, uint32 v) external view returns (Version memory) {
        return _versions[agentId][v];
    }

    function creatorOf(uint256 agentId) external view returns (address) {
        return _agents[agentId].creator;
    }

    function payoutOf(uint256 agentId) external view returns (address) {
        return _agents[agentId].payout;
    }

    function latestVersion(uint256 agentId) external view returns (uint32) {
        return _agents[agentId].latestVersion;
    }

    function isRentable(uint256 agentId) external view returns (bool) {
        Agent storage a = _agents[agentId];
        return a.status == Status.Active && a.rentalsEnabled;
    }
}
